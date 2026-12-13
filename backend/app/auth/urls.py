"""Addresses for the sign-in: this app's own origin, the redirect URI, safe ``next`` paths.

Forwarded headers are treated the way the rest of the app treats them: the
app reads none of them itself. The scheme is the one uvicorn put in the ASGI
scope, which honours ``X-Forwarded-Proto`` only from the proxies listed in its
``FORWARDED_ALLOW_IPS`` (default ``127.0.0.1``); the host is the ``Host``
header the proxy passes on. Set the public URL in Settings (or
``ENGRAM_AUTH_PUBLIC_URL``) behind a TLS-terminating proxy, so the redirect URI
and the Secure cookie flag don't depend on either.
"""

from __future__ import annotations

from urllib.parse import urlsplit

from starlette.types import Scope

from app.auth.config import CALLBACK_PATH, AuthConfig


def _headers(scope: Scope) -> dict[str, str]:
    out: dict[str, str] = {}
    for name, value in scope.get("headers", []):
        out.setdefault(name.decode("latin-1").lower(), value.decode("latin-1"))
    return out


def request_origin(scope: Scope) -> str:
    """``scheme://host`` of the request as received (``ws`` counts as ``http``)."""
    scheme = scope.get("scheme", "http")
    scheme = {"ws": "http", "wss": "https"}.get(scheme, scheme)
    host = _headers(scope).get("host")
    if not host:
        server = scope.get("server") or ("localhost", None)
        host = server[0] if server[1] in (None, 80, 443) else f"{server[0]}:{server[1]}"
    return f"{scheme}://{host}"


def public_origin(scope: Scope, config: AuthConfig) -> str:
    """The configured public origin, or the request's own."""
    return config.public_origin or request_origin(scope)


def redirect_uri(scope: Scope, config: AuthConfig) -> str:
    """Where the provider sends the browser back: ``<public URL>/api/auth/callback``."""
    base = config.public_url or request_origin(scope)
    return base.rstrip("/") + CALLBACK_PATH


def on_public_origin(scope: Scope, config: AuthConfig) -> bool:
    """Whether the request came in on the configured public host (true when none is set).

    The scheme is not compared: behind a TLS-terminating proxy the request
    arrives as http. The port is compared only as written: a public URL
    without one matches a Host header without one.
    """
    if not config.public_url:
        return True
    try:
        want = urlsplit(config.public_origin)
        have = urlsplit(request_origin(scope))
        if (want.hostname or "").lower() != (have.hostname or "").lower():
            return False
        return _explicit_port(want) == _explicit_port(have)
    except ValueError:  # a malformed Host header ("[::1", "x:abc")
        return False


def _explicit_port(parts) -> int | None:
    port = parts.port
    return None if port in (None, 80, 443) else port


def is_https(scope: Scope, config: AuthConfig) -> bool:
    """Whether cookies for this request get the Secure flag.

    True when the request arrived over https (per uvicorn's trusted proxies) or
    on a configured https public URL.
    """
    if scope.get("scheme") in ("https", "wss"):
        return True
    return config.public_url.startswith("https://") and on_public_origin(scope, config)


def safe_next(value: str | None, default: str = "/") -> str:
    """A same-origin path to return to after signing in, or ``default``.

    Only an absolute path on this site is accepted: no scheme, no host, no
    ``//host`` or ``/\\host`` (browsers read both as another site), no
    control characters, and nothing under ``/api/auth`` (no loops).
    """
    if not value or not isinstance(value, str) or len(value) > 2000:
        return default
    if not value.startswith("/") or value.startswith("//") or "\\" in value:
        return default
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        return default
    try:
        parts = urlsplit(value)
    except ValueError:
        return default
    if parts.scheme or parts.netloc:
        return default
    if parts.path == "/api/auth" or parts.path.startswith("/api/auth/"):
        return default
    return value
