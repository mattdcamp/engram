"""The setup code: proof that whoever changes the Sign-in settings can read the server's log.

While sign-in is off, anyone who can reach the API could otherwise point it at
their own provider and turn it on. So, unless the request comes from this
machine (the loopback bypass), saving Sign-in settings and turning sign-in on
need a code that Engram writes only to its own log. The Settings screen asks
for one (``POST /api/auth/setup-code``), the owner reads it with
``kubectl logs`` / ``docker logs`` / the console, and types it in.

The code is kept in memory only (one process; a restart forgets it), lasts
``LIFETIME_SECONDS`` and is reused for that long, so the owner types it once
per session at the screen. Nobody else can make it stop working:

- Asking for a code while one is live gives the same code, and writes it to
  the log at most once per ``LOG_INTERVAL_SECONDS``; asking more often answers
  the same way without another log line, so the log can't be flooded.
- Wrong codes never throw the code away. They are counted in a sliding
  window: after ``MAX_FAILURES`` in ``FAILURE_WINDOW_SECONDS`` every check
  (right or wrong) is refused (HTTP 429) until the window has room again.
  That bounds guessing at 5 a minute, about 150 tries over a code's life,
  against 2**40 possible codes.
"""

from __future__ import annotations

import logging
import secrets
import time
from collections import deque

logger = logging.getLogger(__name__)

LIFETIME_SECONDS = 30 * 60
LOG_INTERVAL_SECONDS = 60
MAX_FAILURES = 5
FAILURE_WINDOW_SECONDS = 60
# Crockford base32 without the letters people misread.
_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_LENGTH = 8  # 40 bits


class TooManyTries(Exception):
    """Too many wrong codes lately; try again in a minute."""


class _Code:
    def __init__(self) -> None:
        self.value: str | None = None
        self.expires_at = 0.0
        self.logged_at: float | None = None
        self.failures: deque[float] = deque()


_code = _Code()


def _now() -> float:
    return time.monotonic()


def _live() -> str | None:
    if _code.value and _now() < _code.expires_at:
        return _code.value
    _code.value = None
    return None


def normalise(value: str | None) -> str:
    """What the owner typed, without spaces, dashes or case."""
    text = (value or "").upper().replace("-", "").replace(" ", "")
    return text.replace("O", "0").replace("I", "1").replace("L", "1")


def display(value: str) -> str:
    return f"{value[:4]}-{value[4:]}"


def issue(asked_by: str = "") -> str:
    """Write the setup code to the log (making one if none is live), at most once a minute.

    Returns it (for tests).
    """
    now = _now()
    value = _live()
    if value is None:
        value = "".join(secrets.choice(_ALPHABET) for _ in range(_LENGTH))
        _code.value = value
        _code.expires_at = now + LIFETIME_SECONDS
        _code.logged_at = None
    if _code.logged_at is not None and now - _code.logged_at < LOG_INTERVAL_SECONDS:
        return display(value)  # already in the log a moment ago
    _code.logged_at = now
    minutes = max(1, int((_code.expires_at - now) // 60))
    # WARNING so it shows at the default log level. It is a one-time code, not
    # a credential that outlives this half hour.
    logger.warning(
        "Sign-in setup code: %s (type it in Settings, Sign-in; good for %d more minutes)%s",
        display(value),
        minutes,
        f"; asked for by {asked_by}" if asked_by else "",
    )
    return display(value)


def _recent_failures(now: float) -> int:
    while _code.failures and now - _code.failures[0] >= FAILURE_WINDOW_SECONDS:
        _code.failures.popleft()
    return len(_code.failures)


def check(value: str | None) -> bool:
    """Whether ``value`` is the live setup code.

    Raises ``TooManyTries`` after ``MAX_FAILURES`` wrong codes within
    ``FAILURE_WINDOW_SECONDS``. A blank value is not counted as a try.
    """
    now = _now()
    if _recent_failures(now) >= MAX_FAILURES:
        raise TooManyTries
    live = _live()
    if not value:
        return False
    if live is not None and secrets.compare_digest(normalise(value).encode(), live.encode()):
        return True
    _code.failures.append(now)
    if len(_code.failures) == MAX_FAILURES:
        logger.warning(
            "Sign-in setup code: %d wrong tries in a minute; refusing tries for a minute",
            MAX_FAILURES,
        )
    return False


def reset_for_tests() -> None:
    _code.value = None
    _code.expires_at = 0.0
    _code.logged_at = None
    _code.failures.clear()
