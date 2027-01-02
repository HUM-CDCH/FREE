"""Transport policy shared by extraction, token counting and transcription."""

import threading

import requests

_ORIGINAL_POST = requests.post


def post(url: str, *, pool: threading.local | None = None, http=requests, **options):
    """Send only to the selected endpoint, including during fallback and streaming."""
    if pool is not None and http is requests and http.post is _ORIGINAL_POST:
        if not hasattr(pool, "session"):
            pool.session = requests.Session()
        http = pool.session
    return http.post(url, allow_redirects=False, **options)


def require_success(response) -> None:
    # requests.raise_for_status accepts 1xx and 3xx. Never trust a redirect body
    # as a model response, even if it happens to contain valid JSON.
    response.raise_for_status()
    status = response.status_code
    if not 200 <= status < 300:
        raise requests.HTTPError(f"Provider returned HTTP {status}", response=response)
