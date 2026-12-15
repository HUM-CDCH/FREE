"""Catalog values typed to their fields."""
import math
import re
from typing import Any

from kei_exp.kie.extract.schema import Node


def typed_value(value: Any, node: Node) -> Any:
    """The value conformed to its field's type, or None when it cannot be."""
    if type(value) is float and not math.isfinite(value):
        return None
    kind = node.type if node.type != "array" else node.item_type
    if kind == "boolean" or isinstance(value, bool) or value is None:
        return value if kind == "boolean" and isinstance(value, bool) else None
    if kind == "integer":
        if type(value) is int:
            return value
        if type(value) is float and value.is_integer():
            return int(value)
        if isinstance(value, str):
            text = value.strip(" \t\r\n")
            if text.isascii() and text.isdigit():
                try:
                    return int(text)
                except ValueError:  # Python limits the number of digits in decimal conversions.
                    return None
        return None
    if kind == "number":
        if isinstance(value, (int, float)):
            return value
        if not isinstance(value, str):
            return None
        text = value.strip(" \t\r\n").replace(",", ".")
        if not re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", text, re.ASCII):
            return None
        parsed = float(text)
        return parsed if math.isfinite(parsed) else None
    try:
        text = str(value).strip() if isinstance(value, (str, int, float)) else ""
    except ValueError:  # The same decimal digit limit applies when rendering integers.
        return None
    if not text:
        return None
    if node.allowed_values is not None and text not in node.allowed_values:
        return None
    return text
