"""Recover only delimited, complete JSON values from a length-limited Article reply."""
import json


def prefix(text):
    decoder = json.JSONDecoder()
    pos = 0

    def whitespace():
        nonlocal pos
        while pos < len(text) and text[pos] in " \t\r\n":
            pos += 1

    def take(char):
        nonlocal pos
        whitespace()
        if text.startswith(char, pos):
            pos += 1
            return True
        return False

    def scalar():
        nonlocal pos
        whitespace()
        value, pos = decoder.raw_decode(text, pos)
        return value

    partial_paths = []

    def member(path):
        nonlocal pos
        whitespace()
        if take("{"):
            values = {}
            if take("}"):
                return values, True
            while True:
                try:
                    key = scalar()
                    if not isinstance(key, str) or key in values or not take(":"):
                        return values, False
                    child = [*path, key]
                    values[key], closed = member(child)
                    if not closed:
                        partial_paths.append(child)
                        return values, False
                except ValueError:
                    return values, False
                if take("}"):
                    return values, True
                if not take(","):
                    return values, False
        if pos < len(text) and text[pos] == "[":
            pos += 1
            items = []
            if take("]"):
                return items, True
            while True:
                try:
                    value = scalar()
                except ValueError:
                    return items, False
                whitespace_delimited = pos < len(text) and text[pos] in " \t\n\r"
                if take("]"):
                    items.append(value)
                    return items, True
                if take(","):
                    items.append(value)
                    continue
                # A number at EOF may still be a prefix of a longer number.
                if pos == len(text) and (type(value) not in (int, float) or whitespace_delimited):
                    items.append(value)
                return items, False
        value = scalar()
        if type(value) in (float, int) and (pos == len(text) or text[pos] not in " \t\n\r,}"):
            raise ValueError("unfinished number")
        return value, True

    fields = {}
    if text.lstrip(" \t\n\r").startswith("{"):
        fields, _ = member([])
    open_array = next((path[0] for path in partial_paths if len(path) == 1
                       and isinstance(fields.get(path[0]), list)), None)
    return {"fields": fields, "openArray": open_array, "partialPaths": partial_paths}


def resume_after(items, passages):
    """Resume past an ordered list only at a unique whole-passage match of its last item."""
    def strings(value):
        if isinstance(value, str):
            yield value
        elif isinstance(value, (dict, list)):
            for child in value.values() if isinstance(value, dict) else value:
                yield from strings(child)
    if items:
        texts = [s.strip() for s in strings(items[-1]) if s.strip()]
        if not texts:
            return None
        longest = max(map(len, texts))
        anchors = {s for s in texts if len(s) == longest}
        if len(anchors) == 1:
            anchor, = anchors
            matches = [i for i, passage in enumerate(passages) if anchor in passage.text]
            if len(matches) == 1 and passages[matches[0]].text.strip() == anchor:
                return matches[0] + 1
    return None


def reconcile(saved, reread, path, partial_paths, invalid_paths):
    """Use completed valid fields once; a re-read must confirm an unanchored list prefix."""
    if path in invalid_paths:
        return reread
    if isinstance(saved, dict) and (path in partial_paths or any(p[:len(path)] == path for p in invalid_paths)):
        merged = dict(reread or {})
        for key, value in saved.items():
            merged[key] = reconcile(value, merged.get(key), (*path, key), partial_paths, invalid_paths)
        return merged
    if isinstance(saved, list) and any(p[:len(path)] == path for p in invalid_paths):
        # The retry may now have a value for an invalid member. Keep its occurrence slot.
        if not isinstance(reread, list) or len(reread) < len(saved):
            raise ValueError("invalid list member could not be reconciled with its re-read")
        result = list(reread)
        for i, item in enumerate(saved):
            child = (*path, i)
            fixed = reconcile(item, result[i], child, partial_paths, invalid_paths)
            if result[i] != fixed:
                raise ValueError("list occurrences changed in its re-read")
            result[i] = fixed
        return result
    if path in partial_paths and isinstance(saved, list):
        if not saved:
            return reread
        if not isinstance(reread, list) or reread[:len(saved)] != saved:
            raise ValueError("truncated array prefix could not be reconciled with its re-read")
        return [*saved, *reread[len(saved):]]
    return saved


def missing_members(value, node, path, partial_paths):
    """A closed object must have all required keys; typed_reading otherwise supplies nulls."""
    if node.type == "array" and node.children and isinstance(value, list):
        objects = ((item, (*path, i)) for i, item in enumerate(value))
    elif node.type == "object" and isinstance(value, dict):
        objects = [(value, path)]
    else:
        return
    for obj, parent in objects:
        if isinstance(obj, dict):
            for child in node.children or ():
                field = (*parent, child.name)
                if child.name in obj:
                    yield from missing_members(obj[child.name], child, field, partial_paths)
                elif parent not in partial_paths:
                    yield field
