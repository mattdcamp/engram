"""A single-flight background worker for occasional, slow, best-effort jobs.

For work that must never block a request or the event loop, may take minutes
(polling another server, say), and only needs its latest request honoured:

* ``request(value)`` returns at once, from any thread or from async code;
* one daemon thread runs the jobs, one at a time; it exists only while there
  is work, so an idle worker costs nothing;
* a request that arrives during a run is kept and run once after it, the
  newest value winning, so a burst of requests makes at most one extra run;
* an exception from a run is logged in one line and never raised, and the
  next request still runs.

Not for work that has to survive a restart (the thread is a daemon and the
pending request lives in memory), and not for anything a user waits on.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import Generic, TypeVar

logger = logging.getLogger(__name__)

T = TypeVar("T")


class CoalescingWorker(Generic[T]):
    def __init__(self, name: str, run: Callable[[T], None]) -> None:
        self._name = name
        self._run = run
        self._lock = threading.Lock()
        self._pending: tuple[T] | None = None
        self._thread: threading.Thread | None = None

    def request(self, value: T) -> None:
        """Run ``run(value)`` in the background; a run in progress goes first."""
        with self._lock:
            self._pending = (value,)
            if self._thread is not None:
                return
            self._thread = threading.Thread(target=self._loop, name=self._name, daemon=True)
            self._thread.start()

    @property
    def busy(self) -> bool:
        """A run is going or waiting."""
        with self._lock:
            return self._thread is not None

    def _loop(self) -> None:
        while True:
            with self._lock:
                pending, self._pending = self._pending, None
                if pending is None:
                    self._thread = None
                    return
            try:
                self._run(pending[0])
            except Exception as e:  # noqa: BLE001 — a background job never surfaces
                logger.warning("%s failed: %s", self._name, type(e).__name__)
