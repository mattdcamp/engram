"""Refuse state-changing requests a browser makes on behalf of another site.

Behind a gateway single sign-on, or with Engram's own sign-in on (app.auth), a
signed-in browser carries its cookie on every request to the app, including one
fired by a page on another site, so that page could drive the API. This
middleware refuses such requests by the headers browsers attach and pages
cannot forge:

- ``Sec-Fetch-Site`` of ``cross-site`` or ``same-site`` refuses a non-GET/HEAD/
  OPTIONS request under ``/api``.
- Without ``Sec-Fetch-Site`` (older browsers), an ``Origin`` must match the
  request's ``Host`` or be in the CORS allow-list.
- A WebSocket handshake with an ``Origin`` gets the same Origin check.

An allow-listed Origin is always accepted: the Vite dev server proxies ``/api``
and ``/ws`` with the browser's ``Origin: http://localhost:5173`` and a rewritten
``Host``, and CORS already trusts those origins. A request with neither header
(curl, scripts, tests, media players) is not a browser acting for a page, so it
passes. ``X-Forwarded-*`` headers are not consulted: anyone can send them.
"""

from collections.abc import Iterable
from urllib.parse import urlsplit

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443}


def _origin_key(origin: str) -> str | None:
    """``scheme://host[:port]`` lower-cased with the default port dropped, or None."""
    try:
        parts = urlsplit(origin.strip())
        host = (parts.hostname or "").lower()
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if not scheme or not host:
        return None
    if ":" in host:
        host = f"[{host}]"
    if port is None or port == _DEFAULT_PORTS.get(scheme):
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


def _host_key(value: str) -> str | None:
    """``host[:port]`` lower-cased, with a default port (80/443) dropped, or None."""
    try:
        parts = urlsplit(f"//{value.strip()}")
        host = (parts.hostname or "").lower()
        port = parts.port
    except ValueError:
        return None
    if not host:
        return None
    if ":" in host:
        host = f"[{host}]"
    if port is None or port in (80, 443):
        return host
    return f"{host}:{port}"


class CrossSiteGuardMiddleware:
    """Pure ASGI middleware; see the module docstring for the rules."""

    def __init__(self, app: ASGIApp, allowed_origins: Iterable[str] = ()) -> None:
        self.app = app
        self.allowed_origins = {k for k in (_origin_key(o) for o in allowed_origins) if k}

    def _origin_allowed(self, origin: str, host: str) -> bool:
        key = _origin_key(origin)
        if key is None:
            return False
        if key in self.allowed_origins:
            return True
        origin_host = _host_key(key.split("://", 1)[1])
        return origin_host is not None and origin_host == _host_key(host)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        headers = {}
        for name, value in scope.get("headers", []):
            headers.setdefault(name.decode("latin-1").lower(), value.decode("latin-1"))
        origin = headers.get("origin")
        host = headers.get("host", "")

        if scope["type"] == "websocket":
            if origin is not None and not self._origin_allowed(origin, host):
                # Closing before accept makes the server answer the handshake
                # with 403; the client sees close code 1008 (policy violation).
                await receive()  # the websocket.connect message
                await send({"type": "websocket.close", "code": 1008})
                return
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET").upper()
        if method in _SAFE_METHODS or not (path == "/api" or path.startswith("/api/")):
            await self.app(scope, receive, send)
            return

        if origin is not None and _origin_key(origin) in self.allowed_origins:
            await self.app(scope, receive, send)
            return

        fetch_site = headers.get("sec-fetch-site")
        if fetch_site is not None:
            refused = fetch_site.strip().lower() in ("cross-site", "same-site")
        else:
            refused = origin is not None and not self._origin_allowed(origin, host)

        if refused:
            response = JSONResponse(
                {"detail": "Cross-site requests are not allowed"}, status_code=403
            )
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)
