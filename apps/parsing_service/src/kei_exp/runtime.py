import requests


def loaded_model(url: str, *, expected: str | None = None) -> tuple[bool, str | None]:
    """Return reachability and a matching served ID, or the first ID on single-model servers."""
    root = url.removesuffix("/chat/completions")
    try:
        response = requests.get(f"{root}/models", timeout=15)
        response.raise_for_status()
        data = response.json()["data"]
        if expected is not None:
            return True, next((item["id"] for item in data if item["id"] == expected), None)
    except (requests.RequestException, ValueError, KeyError, TypeError):
        return False, None
    return True, data[0]["id"] if data else None
