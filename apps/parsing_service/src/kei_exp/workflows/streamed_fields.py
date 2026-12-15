"""Incremental, display-only view of a structured JSON reply."""

import json
from dataclasses import dataclass


@dataclass
class Container:
    value: dict | list
    key: str | int | None
    path: list
    state: str


def catalog_values(preview, nodes):
    """Project Catalog candidates onto template fields, omitting quote and item metadata."""
    writing = {tuple(path) for path in preview["open"]}
    opened = []

    def object_fields(value, children, path):
        return {node["name"]: field(value[node["name"]], node, (*path, node["name"]))
                for node in children if node["name"] in value}

    def field(value, node, path):
        if node["type"] == "array" and isinstance(value, list):
            item = {"type": node.get("itemType") or "object", "children": node.get("children", [])}
            result = [field(child, item, (*path, index)) for index, child in enumerate(value)]
        elif node["type"] == "object" and isinstance(value, dict):
            result = object_fields(value, node.get("children", []), path)
        elif isinstance(value, dict):
            if "value" not in value or (*path, "value") in writing:
                opened.append(list(path))
            return value.get("value", "")
        else:
            result = value
        if path in writing:
            opened.append(list(path))
        return result

    return {"values": object_fields(preview["values"], nodes, ()), "open": opened}


class StreamedFields:
    def __init__(self):
        self.values = {}
        self.stack = []
        self.token = []
        self.kind = None
        self.escaped = False
        self.finished = False
        self.invalid = False
        self.prefix = ''
        self.thinking = False

    def _put(self, value):
        frame = self.stack[-1]
        container, key = frame.value, frame.key
        if isinstance(container, list) and key == len(container):
            container.append(value)
        else:
            container[key] = value

    def _next(self):
        frame = self.stack[-1]
        frame.key = len(frame.value) if isinstance(frame.value, list) else None
        frame.state = 'after'

    def feed(self, delta):
        if self.invalid or self.finished:
            return
        try:
            for char in delta:
                if self.kind in ("key", "text"):
                    self.token.append(char)
                    if self.escaped:
                        self.escaped = False
                    elif char == chr(92):
                        self.escaped = True
                    elif char == '"':
                        value = json.loads("".join(self.token), strict=False)
                        if self.kind == "key":
                            self.stack[-1].key = value
                            self.stack[-1].state = 'colon'
                        else:
                            self._put(value)
                            self._next()
                        self.kind = None
                        self.token.clear()
                    continue
                if self.kind == "atom":
                    if char not in ",]}" and not char.isspace():
                        self.token.append(char)
                        continue
                    self._put(json.loads("".join(self.token)))
                    self._next()
                    self.kind = None
                    self.token.clear()
                if not self.stack:
                    if self.finished:
                        break
                    if self.thinking:
                        self.prefix = (self.prefix + char)[-8:]
                        if self.prefix == "</think>":
                            self.thinking = False
                            self.prefix = ""
                        continue
                    if char.isspace():
                        continue
                    if char == "{" and self.prefix in ("", "```", "```json"):
                        self.stack.append(Container(self.values, None, [], "first"))
                        continue
                    self.prefix += char
                    if self.prefix == "<think>":
                        self.thinking = True
                        self.prefix = ""
                    elif not any(tag.startswith(self.prefix) for tag in ("<think>", "```json")):
                        raise ValueError("expected an object")
                    continue
                frame = self.stack[-1]
                container, key, path = frame.value, frame.key, frame.path
                if char.isspace():
                    continue
                if char == ":" and frame.state == "colon":
                    frame.state = "value"
                    continue
                if char == "," and frame.state == "after":
                    frame.state = "next"
                    continue
                if char in "]}":
                    if frame.state not in ("first", "after") or char != ("]" if isinstance(container, list) else "}"):
                        raise ValueError("mismatched container")
                    self.stack.pop()
                    if self.stack:
                        self._next()
                    else:
                        self.finished = True
                elif frame.state in ("colon", "after") or char in ":,":
                    raise ValueError("unexpected delimiter")
                elif key is None and char != '"':
                    raise ValueError("expected a key")
                elif char == '"':
                    self.kind = "key" if key is None else "text"
                    self.token = [char]
                elif char in "[{":
                    child = [] if char == "[" else {}
                    self._put(child)
                    self.stack.append(Container(child, 0 if char == "[" else None, [*path, key], 'first'))
                else:
                    self.kind = "atom"
                    self.token = [char]
        except (ValueError, TypeError, IndexError, RecursionError):
            self.invalid = True

    def preview(self):
        if self.invalid:
            return {"values": {}, "open": []}
        opened = [frame.path for frame in self.stack[1:]]
        if self.kind == "text":
            frame = self.stack[-1]
            opened.append([*frame.path, frame.key])
            raw = "".join(self.token)
            # A chunk can end inside an escape, including a UTF-16 surrogate pair.
            for trim in range(min(7, len(raw))):
                try:
                    value = json.loads((raw[:-trim] if trim else raw) + '"', strict=False)
                    if value and 0xD800 <= ord(value[-1]) <= 0xDBFF:
                        value = value[:-1]
                    self._put(value)
                    break
                except ValueError:
                    continue
        return {"values": self.values, "open": opened}
