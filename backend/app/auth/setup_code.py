"""The setup code: proof that whoever changes the Sign-in settings can read the server's log.

While sign-in is off, anyone who can reach the API could otherwise point it at
their own provider and turn it on. So, unless the request comes from this
machine (the loopback bypass), saving Sign-in settings and turning sign-in on
need a code that Engram writes only to its own log. The Settings screen asks
for one (``POST /api/auth/setup-code``), the owner reads it with
``kubectl logs`` / ``docker logs`` / the console, and types it in.

The code is kept in memory only (one process; a restart forgets it), lasts
``LIFETIME_SECONDS`` and is reused for that long, so the owner types it once
per session at the screen. Asking again while one is live writes the same code
to the log again rather than replacing it, so nobody can make the owner's code
stop working by asking for codes. After ``MAX_FAILURES`` wrong codes it is
thrown away (and a new one must be asked for), which bounds guessing at five
tries per 40-bit code.
"""

from __future__ import annotations

import logging
import secrets
import time

logger = logging.getLogger(__name__)

LIFETIME_SECONDS = 30 * 60
MAX_FAILURES = 5
# Crockford base32 without the letters people misread.
_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_LENGTH = 8  # 40 bits


class _Code:
    def __init__(self) -> None:
        self.value: str | None = None
        self.expires_at = 0.0
        self.failures = 0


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
    """Write the setup code to the log (making one if none is live). Returns it (for tests)."""
    value = _live()
    if value is None:
        value = "".join(secrets.choice(_ALPHABET) for _ in range(_LENGTH))
        _code.value = value
        _code.expires_at = _now() + LIFETIME_SECONDS
        _code.failures = 0
    minutes = max(1, int((_code.expires_at - _now()) // 60))
    # WARNING so it shows at the default log level. It is a one-time code, not
    # a credential that outlives this half hour.
    logger.warning(
        "Sign-in setup code: %s (type it in Settings, Sign-in; good for %d more minutes)%s",
        display(value),
        minutes,
        f"; asked for by {asked_by}" if asked_by else "",
    )
    return display(value)


def check(value: str | None) -> bool:
    """Whether ``value`` is the live setup code. Wrong guesses use the code up."""
    live = _live()
    if live is None or not value:
        return False
    if secrets.compare_digest(normalise(value).encode(), live.encode()):
        return True
    _code.failures += 1
    if _code.failures >= MAX_FAILURES:
        logger.warning("Sign-in setup code thrown away after %d wrong tries", _code.failures)
        _code.value = None
    return False


def reset_for_tests() -> None:
    _code.value = None
    _code.expires_at = 0.0
    _code.failures = 0
