"""Media player links: one track's stream and playlist, without a session.

A media player (VLC, mpv) can't sign in, so with sign-in on the plain
``/api/jobs/{job}/titles/{title}/media`` and ``.../playlist.m3u`` URLs answer
401 to it. With the **Media player links** setting on, a signed-in person can
ask ``GET /api/jobs/{job}/titles/{title}/play-link`` for URLs that carry a
token. The token is signed with the session secret (itsdangerous, its own salt)
and names exactly one job id and one title id; it lasts 12 hours.

What a token opens, and nothing else: a ``GET`` or ``HEAD`` (plain HTTP, never
a WebSocket) for exactly the media or playlist path of the job and title it
names, while sign-in and the setting are both on. Each request is checked on
its own, so a player's Range requests and reconnects need no cookie. Turning
the setting off closes every link at once; there is no per-link revocation.

The token is a query parameter, so it would show in uvicorn's access log;
``RedactTokenFilter`` replaces it there with ``***``.
"""

from __future__ import annotations

import logging
import re
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlencode

from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from starlette.types import Scope

from app.auth.config import AuthConfig
from app.auth.urls import on_public_origin, request_origin

LINK_HOURS = 12
LINK_SECONDS = LINK_HOURS * 3600
TOKEN_PARAM = "token"
SCOPE_ACCESS = "media-link"
_SALT = "engram-media-link"
_MAX_TOKEN_LENGTH = 512
# Only these two paths, with ASCII digits (no signs, no Unicode digits).
_PATH_RE = re.compile(r"^/api/jobs/([0-9]{1,18})/titles/([0-9]{1,18})/(?:media|playlist\.m3u)$")
_TOKEN_IN_TEXT = re.compile(r"([?&]" + TOKEN_PARAM + r"=)[^&\s\"]*")


def _serializer(secret: str) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(secret, salt=_SALT)


def make_token(secret: str, job_id: int, title_id: int) -> str:
    """A token for exactly this job and title, good for ``LINK_HOURS``."""
    if not secret:
        raise ValueError("no session secret")
    return _serializer(secret).dumps([int(job_id), int(title_id)])


def check_token(
    secret: str, token: str | None, job_id: int, title_id: int, max_age: int = LINK_SECONDS
) -> bool:
    """Whether ``token`` is a live token for exactly this job and title.

    The signature is compared in constant time by itsdangerous.
    """
    if not secret or not token or len(token) > _MAX_TOKEN_LENGTH:
        return False
    try:
        data = _serializer(secret).loads(token, max_age=max_age)
    except (BadSignature, SignatureExpired):
        return False
    except Exception:  # noqa: BLE001 — anything odd in a token is "no"
        return False
    return (
        isinstance(data, list)
        and len(data) == 2
        and all(type(v) is int for v in data)
        and data == [job_id, title_id]
    )


def link_target(path: str) -> tuple[int, int] | None:
    """(job id, title id) when ``path`` is a media or playlist path, else None."""
    match = _PATH_RE.match(path)
    if match is None:
        return None
    return int(match.group(1)), int(match.group(2))


def token_from_query(query_string: bytes | str) -> str | None:
    """The token from a query string, or None when it is missing or given twice."""
    if isinstance(query_string, bytes):
        query_string = query_string.decode("latin-1")
    values = parse_qs(query_string, keep_blank_values=True).get(TOKEN_PARAM, [])
    if len(values) != 1:
        return None
    return values[0]


def request_allowed(scope: Scope, config: AuthConfig, secret: str) -> bool:
    """Whether this request gets in on a media link (sign-in being on).

    Only a plain HTTP ``GET``/``HEAD`` for exactly a media or playlist path,
    with a valid token for that same job and title, while the setting is on.
    """
    if not config.media_links or scope.get("type") != "http":
        return False
    if scope.get("method", "").upper() not in ("GET", "HEAD"):
        return False
    target = link_target(scope.get("path", ""))
    if target is None:
        return False
    token = token_from_query(scope.get("query_string", b""))
    return check_token(secret, token, *target)


def link_origin(scope: Scope, config: AuthConfig) -> str:
    """The origin to put in a link: the public URL when the request came in on it.

    Behind a TLS-terminating gateway the request arrives as http; on the public
    host the configured (https) public URL is the right one. On any other
    address (a LAN IP, ``localhost`` through a port-forward) the request's own
    origin is, so a player on the same network gets an address it can reach.
    """
    if config.public_url and on_public_origin(scope, config):
        return config.public_origin
    return request_origin(scope)


def with_token(url: str, token: str | None) -> str:
    if not token:
        return url
    return f"{url}?{urlencode({TOKEN_PARAM: token})}"


def expires_at(now: datetime | None = None) -> datetime:
    return (now or datetime.now(UTC)) + timedelta(seconds=LINK_SECONDS)


# The access log ---------------------------------------------------------------


def redact(text: str) -> str:
    """``text`` with the value of any ``token=`` query parameter replaced by ``***``."""
    if TOKEN_PARAM + "=" not in text:
        return text
    return _TOKEN_IN_TEXT.sub(r"\1***", text)


class RedactTokenFilter(logging.Filter):
    """Keeps media link tokens out of uvicorn's access log.

    uvicorn logs ``(client, method, path with query, http version, status)``;
    the path argument is rewritten before the line is formatted.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and args:
            record.args = tuple(redact(a) if isinstance(a, str) else a for a in args)
        if isinstance(record.msg, str):
            record.msg = redact(record.msg)
        return True


def install_access_log_redaction() -> None:
    """Add ``RedactTokenFilter`` to uvicorn's access logger (once)."""
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, RedactTokenFilter) for f in access.filters):
        access.addFilter(RedactTokenFilter())
