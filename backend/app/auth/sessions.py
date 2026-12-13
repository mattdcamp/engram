"""Signed-in sessions: a small signed cookie pointing at a row in ``auth_sessions``.

The cookie (``engram_session``) is ``<random id>.<timestamp>.<signature>``
(itsdangerous ``TimestampSigner``, about 80 bytes): no tokens, no claims, so
the WebSocket handshake that carries it stays far under any header limit.
HttpOnly, SameSite=Lax, Path=/, Secure on https. The row holds who signed in
and when the session ends; every request checks that the row exists, has not
expired, belongs to the provider and client in force, and that the user's
groups are still allowed, so tightening the groups or switching provider takes
effect at once.

The sign-in flow keeps its state, nonce and PKCE verifier in a second signed
cookie (``engram_auth_flow``) scoped to ``/api/auth`` for ten minutes, so it is
never sent anywhere else and a restart mid-sign-in doesn't lose it.
"""

from __future__ import annotations

import hashlib
import json
import secrets
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from itsdangerous import BadSignature, SignatureExpired, TimestampSigner, URLSafeTimedSerializer
from sqlalchemy import delete
from sqlmodel import select

from app.auth.config import AuthConfig
from app.auth.urls import is_https
from app.models.auth_session import AuthSession

SESSION_COOKIE = "engram_session"
# On https the session cookie carries the __Host- prefix: the browser then
# takes it only with Secure, Path=/ and no Domain, so a sibling subdomain or a
# plain-http page can't plant one. On http (a LAN address, loopback) the plain name.
SECURE_SESSION_COOKIE = "__Host-" + SESSION_COOKIE
FLOW_COOKIE = "engram_auth_flow"
FLOW_COOKIE_PATH = "/api/auth"
# The flow cookie follows the same rule; __Host- needs Path=/.
SECURE_FLOW_COOKIE = "__Host-" + FLOW_COOKIE
FLOW_MAX_AGE = 600
_SESSION_SALT = "engram-session"
_FLOW_SALT = "engram-auth-flow"
# How long a looked-up session is trusted before the row is read again. Sign-out
# and disable drop it from the cache at once; this only bounds a change made by
# another route of entry (a hand edit of the database).
CACHE_SECONDS = 10.0


def session_cookie_name(scope, config: AuthConfig) -> str:
    """The session cookie's name for this request: the only one read or written for it."""
    return SECURE_SESSION_COOKIE if is_https(scope, config) else SESSION_COOKIE


def flow_cookie(scope, config: AuthConfig) -> tuple[str, str]:
    """The flow cookie's (name, path) for this request: the only one read or written for it."""
    if is_https(scope, config):
        return SECURE_FLOW_COOKIE, "/"
    return FLOW_COOKIE, FLOW_COOKIE_PATH


@dataclass(frozen=True)
class SignedInUser:
    """Who a request is from."""

    subject: str
    name: str
    email: str
    groups: tuple[str, ...]
    expires_at: datetime
    id_hash: str
    provider_key: str
    id_token: str | None = None

    def public(self) -> dict[str, Any]:
        return {
            "subject": self.subject,
            "name": self.name,
            "email": self.email,
            "groups": list(self.groups),
            "expires_at": _aware(self.expires_at).isoformat(),
        }


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _aware(value: datetime) -> datetime:
    # SQLModel's UTCDateTime hands back aware UTC; be safe with a naive one.
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


def _hash(session_id: str) -> str:
    return hashlib.sha256(session_id.encode()).hexdigest()


def _signer(secret: str) -> TimestampSigner:
    return TimestampSigner(secret, salt=_SESSION_SALT)


def unsign(secret: str, value: str | None, max_age: int) -> str | None:
    """The session id in a cookie value, or None if it is forged, garbled or too old."""
    if not value or not secret or len(value) > 512:
        return None
    try:
        return _signer(secret).unsign(value, max_age=max_age).decode()
    except (BadSignature, SignatureExpired, UnicodeDecodeError):
        return None


_cache: dict[str, tuple[float, SignedInUser]] = {}


def _db_session():
    # Looked up at call time so tests that point app.database at another engine
    # are honoured.
    import app.database as database

    return database.async_session()


async def create(
    config: AuthConfig,
    secret: str,
    *,
    subject: str,
    name: str,
    email: str,
    groups: list[str],
    id_token: str | None,
) -> tuple[str, SignedInUser]:
    """Store a new session; returns the cookie value and the user."""
    session_id = secrets.token_urlsafe(32)
    now = _utcnow()
    row = AuthSession(
        id_hash=_hash(session_id),
        subject=subject,
        name=name,
        email=email,
        groups_json=json.dumps(list(groups)),
        id_token=id_token,
        provider_key=config.provider_key,
        created_at=now,
        expires_at=now + timedelta(hours=config.session_hours),
    )
    async with _db_session() as db:
        # Expired sessions are swept whenever a new one starts.
        await db.execute(delete(AuthSession).where(AuthSession.expires_at <= now))
        db.add(row)
        await db.commit()
    user = _user(row)
    return _signer(secret).sign(session_id).decode(), user


def _user(row: AuthSession) -> SignedInUser:
    try:
        groups = tuple(str(g) for g in json.loads(row.groups_json or "[]"))
    except (TypeError, ValueError):
        groups = ()
    return SignedInUser(
        subject=row.subject,
        name=row.name,
        email=row.email,
        groups=groups,
        expires_at=row.expires_at,
        id_hash=row.id_hash,
        provider_key=row.provider_key,
        id_token=row.id_token,
    )


async def lookup(config: AuthConfig, secret: str, cookie_value: str | None) -> SignedInUser | None:
    """The signed-in user for a cookie, or None. Checks expiry, provider and groups."""
    max_age = config.session_hours * 3600
    session_id = unsign(secret, cookie_value, max_age)
    if session_id is None:
        return None
    id_hash = _hash(session_id)
    now_mono = time.monotonic()
    cached = _cache.get(id_hash)
    if cached and now_mono - cached[0] < CACHE_SECONDS:
        user = cached[1]
    else:
        async with _db_session() as db:
            row = (
                await db.execute(select(AuthSession).where(AuthSession.id_hash == id_hash))
            ).scalar_one_or_none()
        if row is None:
            _cache.pop(id_hash, None)
            return None
        user = _user(row)
        _cache[id_hash] = (now_mono, user)
    if _aware(user.expires_at) <= _utcnow():
        return None
    if user.provider_key != config.provider_key:
        return None
    if not config.groups_allowed(user.groups):
        return None
    return user


async def end(config: AuthConfig, secret: str, cookie_value: str | None) -> SignedInUser | None:
    """Delete the session a cookie names (if any); returns who it was."""
    session_id = unsign(secret, cookie_value, config.session_hours * 3600)
    if session_id is None:
        return None
    id_hash = _hash(session_id)
    _cache.pop(id_hash, None)
    async with _db_session() as db:
        row = (
            await db.execute(select(AuthSession).where(AuthSession.id_hash == id_hash))
        ).scalar_one_or_none()
        if row is None:
            return None
        user = _user(row)
        await db.delete(row)
        await db.commit()
    return user


async def end_all() -> None:
    """Sign everybody out."""
    _cache.clear()
    async with _db_session() as db:
        await db.execute(delete(AuthSession))
        await db.commit()


def clear_cache() -> None:
    _cache.clear()


# The sign-in flow cookie --------------------------------------------------


def dump_flow(secret: str, data: dict[str, Any]) -> str:
    return URLSafeTimedSerializer(secret, salt=_FLOW_SALT).dumps(data)


def load_flow(secret: str, value: str | None) -> dict[str, Any] | None:
    if not value or len(value) > 4096:
        return None
    try:
        data = URLSafeTimedSerializer(secret, salt=_FLOW_SALT).loads(value, max_age=FLOW_MAX_AGE)
    except (BadSignature, SignatureExpired):
        return None
    return data if isinstance(data, dict) else None


def cookie_value(scope_headers: list[tuple[bytes, bytes]], name: str) -> str | None:
    """A cookie's value from raw ASGI headers (the first one with that name)."""
    for header, raw in scope_headers:
        if header.lower() != b"cookie":
            continue
        for part in raw.decode("latin-1").split(";"):
            key, sep, value = part.strip().partition("=")
            if sep and key == name:
                return value.strip().strip('"')
    return None
