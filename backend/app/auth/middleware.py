"""Which requests need a signed-in session, and what they get without one.

Off (the default): every request passes straight through, untouched.

On: every request needs a session except

- ``/health`` (probes, and the page's own reachability check),
- the sign-in routes: ``/api/auth/login``, ``/api/auth/callback``,
  ``/api/auth/logout`` and ``/api/auth/me`` (which answers 401 itself),
- what a signed-out screen needs: ``/signed-out``, ``/assets/*``, ``/brand/*``
  and the build's root files (favicon and the like), which hold no data,
- a direct request from this machine (loopback) or from a configured trusted
  network. "Direct" means it carries no ``X-Forwarded-For``, ``X-Real-IP`` or
  ``Forwarded`` header: a request a proxy passed on is never trusted by its
  peer address, so a reverse proxy on the same host can't open the app.
  It must also be addressed to a name DNS rebinding can't use: its ``Host``
  is ``localhost``, ``*.localhost`` or an IP literal (``check_trusted_host``).
  A page on an attacker's domain that rebinds to 127.0.0.1 (say, through a
  ``kubectl port-forward``) arrives with the attacker's host name and gets no
  bypass.
- with the **Media player links** setting on: a ``GET``/``HEAD`` for exactly
  one track's ``/media`` or ``/playlist.m3u`` carrying a valid, unexpired
  token for that same job and title (``app.auth.media_links``).

Without a session, an ``/api/*`` request gets ``401`` JSON (never a redirect),
a page (``GET``/``HEAD`` outside ``/api``) is sent to ``/api/auth/login`` with
``next`` set to where it was going, and a WebSocket handshake is closed with
1008 before it is accepted.

The signed-in user (or the bypass reason) is put in the ASGI scope under
``engram.auth`` for ``/api/auth/me``.
"""

from __future__ import annotations

import ipaddress
import logging
from urllib.parse import quote

from starlette.responses import JSONResponse, RedirectResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.auth import config as auth_config
from app.auth import media_links, sessions
from app.auth.config import SIGNED_OUT_PATH
from app.core.security import sanitize_log_value

logger = logging.getLogger(__name__)

SCOPE_KEY = "engram.auth"

OPEN_PATHS = frozenset(
    {
        "/health",
        "/api/auth/login",
        "/api/auth/callback",
        "/api/auth/logout",
        "/api/auth/me",
        SIGNED_OUT_PATH,
    }
)
OPEN_PREFIXES = ("/assets/", "/brand/")
_PROXY_HEADERS = (b"x-forwarded-for", b"x-real-ip", b"forwarded")

# Root-level files of the frontend build (favicon.ico, ...). main.py fills this
# from the same listing it serves them from.
_open_root_files: set[str] = set()


def allow_root_files(names) -> None:
    _open_root_files.update(f"/{name}" for name in names)


def is_open_path(path: str) -> bool:
    return path in OPEN_PATHS or path.startswith(OPEN_PREFIXES) or path in _open_root_files


def _proxied(scope: Scope) -> bool:
    return any(name.lower() in _PROXY_HEADERS for name, _ in scope.get("headers", []))


def _trusted_host(scope: Scope) -> bool:
    """Whether the Host header is a loopback name or an IP literal (not a rebindable name)."""
    from fastapi import HTTPException
    from starlette.requests import HTTPConnection

    from app.api.guards import check_trusted_host

    try:
        check_trusted_host(HTTPConnection(scope))  # reads only the headers
    except HTTPException:
        return False
    return True


def bypass_reason(scope: Scope, config: auth_config.AuthConfig) -> str | None:
    """``"loopback"`` or ``"trusted-network"`` for a direct request that skips sign-in."""
    if _proxied(scope) or not _trusted_host(scope):
        return None
    client = scope.get("client")
    host = client[0] if client else None
    if not host:
        return None
    from app.api.guards import is_loopback

    if is_loopback(host):
        return "loopback"
    if not config.trusted_networks:
        return None
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return None
    mapped = getattr(addr, "ipv4_mapped", None)
    for network in config.trusted_networks:
        if addr in network or (mapped is not None and mapped in network):
            return "trusted-network"
    return None


async def current_user(scope: Scope) -> sessions.SignedInUser | None:
    """The signed-in user for a request's session cookie, or None."""
    config = auth_config.current()
    secret = await auth_config.ensure_session_secret()
    name = sessions.session_cookie_name(scope, config)
    value = sessions.cookie_value(scope.get("headers", []), name)
    if value is None:
        return None
    return await sessions.lookup(config, secret, value)


class SignInMiddleware:
    """Pure ASGI middleware; see the module docstring for the rules."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket") or not auth_config.is_enabled():
            await self.app(scope, receive, send)
            return

        config = auth_config.current()
        path = scope.get("path", "")
        if is_open_path(path) and not path.startswith("/api/auth/"):
            # Static files, /health and the signed-out page: nobody to look up.
            await self.app(scope, receive, send)
            return
        reason = bypass_reason(scope, config)
        if reason is not None:
            scope[SCOPE_KEY] = {"access": reason}
            await self.app(scope, receive, send)
            return

        if config.media_links and media_links.link_target(path) is not None:
            # A media player link: one track's stream or playlist, GET/HEAD only.
            try:
                secret = await auth_config.ensure_session_secret()
                allowed = media_links.request_allowed(scope, config, secret)
            except Exception:  # noqa: BLE001 — a failed check is "no link"
                logger.exception("Sign-in: media link check failed")
                allowed = False
            if allowed:
                scope[SCOPE_KEY] = {"access": media_links.SCOPE_ACCESS}
                await self.app(scope, receive, send)
                return

        user = None
        if config.complete:
            try:
                user = await current_user(scope)
            except Exception:  # noqa: BLE001 — a failed lookup is "not signed in"
                logger.exception("Sign-in: session lookup failed")
                user = None
        if user is not None:
            scope[SCOPE_KEY] = {"access": "session", "user": user}
            await self.app(scope, receive, send)
            return

        if is_open_path(path):
            await self.app(scope, receive, send)
            return

        await self._refuse(scope, receive, send, path)

    async def _refuse(self, scope: Scope, receive: Receive, send: Send, path: str) -> None:
        if scope["type"] == "websocket":
            await receive()  # the websocket.connect message
            await send({"type": "websocket.close", "code": 1008})
            return
        method = scope.get("method", "GET").upper()
        is_api = path == "/api" or path.startswith("/api/")
        if not is_api and method in ("GET", "HEAD"):
            target = path
            query = scope.get("query_string", b"").decode("latin-1")
            if query:
                target += "?" + query
            response = RedirectResponse(
                "/api/auth/login?next=" + quote(target, safe=""), status_code=302
            )
            response.headers["Cache-Control"] = "no-store"
        else:
            logger.debug(
                "Sign-in required: %s %s", sanitize_log_value(method), sanitize_log_value(path)
            )
            response = JSONResponse({"detail": "Sign-in required"}, status_code=401)
            response.headers["Cache-Control"] = "no-store"
        await response(scope, receive, send)
