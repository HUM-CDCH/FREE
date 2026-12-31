"""Bound idle time during CLI extraction, including writes to a blocked child."""
import os
import signal
import threading
import time
from contextlib import suppress


class CliWatchdog:
    """One timer thread per process. Only accepted model output extends its deadline."""

    def __init__(self, pid: int, timeout: float):
        self._pid = pid
        self._timeout = timeout
        self._deadline = time.monotonic() + timeout
        self._condition = threading.Condition()
        self._closed = False
        self.expired = False
        self._thread = threading.Thread(target=self._watch, daemon=True)
        self._thread.start()

    def remaining(self) -> float:
        return max(0.0, self._deadline - time.monotonic())

    def progress(self) -> None:
        with self._condition:
            now = time.monotonic()
            if now < self._deadline:
                # The timer wakes at the old deadline and checks again. No thread per token.
                self._deadline = now + self._timeout

    def _watch(self) -> None:
        with self._condition:
            while not self._closed:
                remaining = self.remaining()
                if not remaining:
                    self.expired = True
                    break
                self._condition.wait(remaining)
        if self.expired:
            with suppress(ProcessLookupError):
                os.killpg(self._pid, signal.SIGKILL)

    def close(self) -> None:
        # Stop the watchdog before reaping the child, while its group ID is still reserved.
        with self._condition:
            self._closed = True
            self._condition.notify()
        self._thread.join()
