"""Network-origin FastAPI dependencies shared by the API routers.

These live here rather than in ``routes.py`` so a router that needs a gate does
not have to import the whole route module to get one. ``validation.py`` importing
``routes.py`` for ``require_localhost_or_lan`` created an import cycle
(``routes.py`` imports ``validation.py`` back, inside function bodies), which
CodeQL flags and which makes the dependency direction between the two routers
ambiguous. Both now depend on this leaf module instead.

``routes.py`` re-exports these names, so existing imports and the
``app.dependency_overrides[require_localhost]`` pattern used across the test
suite keep working unchanged.
"""

import ipaddress
import logging

from fastapi import HTTPException, Request

# Safe at module scope: app.config and app.core.security import only the stdlib
# and pydantic, so neither can reintroduce the import cycle this leaf module
# exists to avoid. (get_config below stays function-local for exactly that
# reason.)
from app.config import settings
from app.core.security import sanitize_log_value

logger = logging.getLogger(__name__)


def is_loopback(host: str | None) -> bool:
    """True if ``host`` names the local machine.

    Covers every loopback form a peer address can take: IPv4 (`127.0.0.0/8`),
    IPv6 (`::1`), and the IPv4-mapped IPv6 loopback (`::ffff:127.0.0.1`) that
    arrives on dual-stack binds (`HOST=::`). `localhost` is kept as an explicit
    fallback: Starlette normally reports a numeric peer address, but a literal
    hostname is accepted rather than silently rejected.
    """
    if not host:
        return False
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return host == "localhost"
    if addr.is_loopback:
        return True
    # Python < 3.13's is_loopback does not unwrap IPv4-mapped addresses, so
    # check the mapped IPv4 explicitly for version-independent correctness.
    mapped = getattr(addr, "ipv4_mapped", None)
    return bool(mapped and mapped.is_loopback)


def require_localhost(request: Request) -> None:
    """FastAPI dependency: 403 unless the request came from the host machine.

    Used by endpoints that surface or mutate privacy-sensitive local data
    (e.g. ripping history, DiscDB/fingerprint contributions) so they stay
    reachable from the dashboard but not from LAN peers when
    `allow_lan_access=True` opens the bind to all interfaces. Tests should
    override the dependency via
    `app.dependency_overrides[require_localhost] = lambda: None` rather than
    spoofing peer addresses.
    """
    if not is_loopback(request.client.host if request.client else None):
        raise HTTPException(
            status_code=403, detail="This endpoint is only reachable from the host machine"
        )


def require_debug() -> None:
    """FastAPI dependency: 403 unless the server is running in debug mode.

    Gates the developer-only surfaces: the ``/api/simulate/*`` fixtures and the
    ``/api/test/*`` matcher harness. It lives here rather than in ``routes.py``
    so ``test_routes.py`` can take the gate without importing the whole route
    module, the same reason the origin gates above moved here.
    """
    if not settings.debug:
        raise HTTPException(status_code=403, detail="Only available in debug mode")


_TRUSTED_HOST_DETAIL = (
    "This action is only allowed when the dashboard is opened by IP address or as localhost."
)


def check_trusted_host(request: Request, detail: str = _TRUSTED_HOST_DETAIL) -> None:
    """403 with ``detail`` unless the Host header names this machine in a way DNS rebinding can't.

    A rebinding page reaches the loopback API under the attacker's own host name,
    so it is same-origin to itself and a custom header does not stop it. Only
    loopback names and IP literals (what LAN users type) are accepted; no
    configured host name is trusted, because ``dashboard_base_url`` is writable by
    the same page through ``PUT /api/config``.
    """
    from urllib.parse import urlsplit

    try:
        host = (urlsplit(f"//{request.headers.get('host', '')}").hostname or "").lower()
    except ValueError:  # a malformed Host ("[::1", "x:abc"): not trusted
        raise HTTPException(status_code=403, detail=detail) from None
    if host == "localhost" or host.endswith(".localhost"):
        return
    try:
        ipaddress.ip_address(host)
        return
    except ValueError:
        pass
    raise HTTPException(status_code=403, detail=detail)


def require_trusted_host(request: Request) -> None:
    """FastAPI dependency form of ``check_trusted_host``.

    Parameterless on purpose: a ``detail`` argument on a dependency would be
    exposed as a query parameter, letting callers set the 403 text.
    """
    check_trusted_host(request)


def require_custom_header(request: Request) -> None:
    """FastAPI dependency: 403 unless the request carries ``X-Engram-Request``.

    A custom header makes a cross-origin call non-simple, so a browser must
    preflight it and the CORS allowlist (the dev origin only) refuses. Without
    it, any web page the user visits could fire a plain cross-site form POST at
    ``localhost`` and trigger a disruptive host-level action such as a restart.
    The dashboard sets the header; it is not a credential and carries no secret.
    """
    if not request.headers.get("x-engram-request"):
        raise HTTPException(status_code=403, detail="Missing X-Engram-Request header")


RESTART_NOT_ADMIN = (
    "Only an admin can restart Engram while sign-in is on: someone in the admin groups "
    "(or, with none set, anyone allowed in), or a request from Engram's own machine."
)


def _restart_allowed_by_sign_in(request: Request) -> bool:
    """While sign-in is on: True for loopback or a signed-in admin, else 403. Off: False.

    Only the restart endpoints use this. Behind a gateway the peer is never
    loopback and the Host is a name, so the origin gates below can't be met;
    a signed-in admin is the owner's own say-so instead. A session cookie is
    tied to the real host name, so a DNS-rebinding page has none. While sign-in
    is on, anyone else is refused, even from the LAN or a trusted network.
    """
    from app.auth import config as auth_config
    from app.auth.middleware import SCOPE_KEY, bypass_reason

    if not auth_config.is_enabled():
        return False
    config = auth_config.current()
    if bypass_reason(request.scope, config) == "loopback":
        return True
    user = (request.scope.get(SCOPE_KEY) or {}).get("user")
    if user is not None and config.is_admin(user.groups):
        return True
    raise HTTPException(status_code=403, detail=RESTART_NOT_ADMIN)


async def require_restart_status_access(request: Request) -> None:
    """``/restart/status``: sign-in on, loopback or an admin; off, ``require_localhost_or_lan``."""
    if _restart_allowed_by_sign_in(request):
        return
    await require_localhost_or_lan(request)


async def require_restart_access(request: Request) -> None:
    """``/restart``: sign-in on, loopback or an admin; off, LAN gate plus trusted Host as before.

    The ``X-Engram-Request`` check (``require_custom_header``) applies either way.
    """
    if _restart_allowed_by_sign_in(request):
        return
    await require_localhost_or_lan(request)
    check_trusted_host(request)


async def require_localhost_or_lan(request: Request) -> None:
    """FastAPI dependency: allow loopback always, LAN peers only when opted in.

    Like `require_localhost`, but a non-loopback (LAN) client is also permitted
    when the user has explicitly enabled `allow_lan_access`. Used by the manual
    *import* endpoints so headless/Docker deployments, where the dashboard is
    reached from another machine, can browse and import, while the more
    sensitive fingerprint/contribution endpoints stay strictly host-only via
    `require_localhost`. Also used by the AI connection test, which spends the
    user's money on each call.

    The filesystem-browse surface this exposes is why the gate is the explicit
    opt-in rather than always-on: enabling `allow_lan_access` is the user's
    statement that they trust their network.
    """
    peer = request.client.host if request.client else None
    if is_loopback(peer):
        return
    try:
        from app.services.config_service import get_config

        config = await get_config()
        allow_lan = bool(config.allow_lan_access)
    except Exception:  # noqa: BLE001 — a config read failure must fail closed
        allow_lan = False
    if not allow_lan:
        # Logged because an HTTPException raised from a dependency produces
        # nothing but a bare uvicorn access line, which reads as an unexplained
        # 403. Docker-behind-a-proxy deployments hit this on every such call
        # (the peer is the proxy container, never loopback), so the server log
        # has to say which gate closed and what turns it off.
        #
        # The request path is attacker-controlled and reaches here percent-decoded
        # (uvicorn unquotes it into the ASGI scope), so it is sanitized like every
        # other tainted log value in this codebase (py/log-injection). Starlette's
        # URL parsing happens to drop CR/LF already, but terminal escapes survive
        # it, and relying on that incidental behaviour is not a control.
        logger.warning(
            "Refused %s %s from non-loopback peer %s: allow_lan_access is off",
            sanitize_log_value(request.method),
            sanitize_log_value(request.url.path),
            sanitize_log_value(peer or "unknown"),
        )
        raise HTTPException(
            status_code=403,
            detail=(
                "This endpoint is only reachable from the host machine. To use it "
                "from another device (e.g. a Docker deployment), enable LAN access "
                "in Settings."
            ),
        )
