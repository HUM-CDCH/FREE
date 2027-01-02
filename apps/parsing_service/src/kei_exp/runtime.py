from urllib.parse import urlsplit

import requests


def image_support(model: dict) -> bool | None:
    """An explicit refusal wins across declarations. Missing metadata is inconclusive."""
    supported = None
    for record in (model, model.get("architecture"), model.get("capabilities")):
        if not isinstance(record, dict):
            continue
        for name in ("input_modalities", "inputModalities"):
            values = record.get(name)
            if isinstance(values, list) and values and all(isinstance(v, str) and v.strip() for v in values):
                if not any(v.strip().lower() in ("image", "images", "vision") for v in values):
                    return False
                supported = True
        for name in ("supports_vision", "supportsVision", "vision"):
            flag = record.get(name)
            if flag is False:
                return False
            if flag is True:
                supported = True
    return supported


def served_model(url: str, *, expected: str | None = None, timeout: int = 3) -> tuple[bool, str | None, bool | None]:
    """Read model metadata from the configured endpoint only, without sending a document."""
    try:
        parts = urlsplit(url)
        if parts.username or parts.password or parts.query or parts.fragment:
            return False, None, None
        root = url.removesuffix("/chat/completions")
        response = requests.get(f"{root}/models", timeout=timeout, allow_redirects=False)
        if response.status_code != 200:
            return False, None, None
        data = response.json()["data"]
        if not isinstance(data, list):
            return False, None, None
        # A catalog can repeat an ID. Combine only the selected model's declarations.
        served = None
        images = None
        for model in data:
            if not isinstance(model, dict) or not isinstance(model.get("id"), str):
                continue
            if expected is None:
                expected = model["id"]
            if model["id"] != expected:
                continue
            served = expected
            support = image_support(model)
            if support is False:
                return True, served, False
            if support is True:
                images = True
    except (requests.RequestException, ValueError, KeyError, TypeError):
        return False, None, None
    return True, served, images


def loaded_model(url: str, *, expected: str | None = None) -> tuple[bool, str | None]:
    """Return reachability and a matching served ID, or the first ID on single-model servers."""
    return served_model(url, expected=expected, timeout=15)[:2]
