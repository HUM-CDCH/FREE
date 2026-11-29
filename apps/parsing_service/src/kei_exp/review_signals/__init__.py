"""Background assessments for Studio review priorities."""
from threading import Lock

# Every review model loads under this lock, whichever job or thread asks: first concurrent transformers imports fail.
MODEL_LOADING = Lock()
