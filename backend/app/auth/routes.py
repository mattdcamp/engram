"""``/api/auth/*``: sign in, sign out, who am I, and the Sign-in settings.

Turning sign-in on can't lock anyone out: ``POST /api/auth/enable`` runs the
connection test, then sends the browser through a real sign-in with the saved
settings, and only the callback of that sign-in switches it on (and only when
the user who signed in is allowed by the group rule). If anything fails,
sign-in stays off. ``PUT /api/auth/settings`` never changes the switch, and
while sign-in is on it refuses changes to the provider settings (turn it off
first) and to the allowed groups when they would shut out the person making
the change.
"""

from __future__ import annotations

import logging
import re
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from app.auth import config as auth_config
from app.auth import provider, sessions
from app.auth.config import (
    FIELDS,
    MAX_SESSION_HOURS,
    SIGNED_OUT_PATH,
    AuthConfig,
    check_url,
    parse_networks,
    split_list,
)
from app.auth.middleware import SCOPE_KEY
from app.auth.urls import (
    is_https,
    on_public_origin,
    public_origin,
    redirect_uri,
    safe_next,
)
from app.core.security import sanitize_log_value

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/auth", tags=["auth"])

MASK = "***"
ENABLE_RETURN = "/settings?sign_in=enabled"
ENABLE_FAILED = "/settings?sign_in=failed"
ENABLE_DENIED = "/settings?sign_in=denied"
# Settings that pick the provider, client or redirect URI. Changing one while
# sign-in is on could leave nobody able to sign in, so it must be off first.
PROVIDER_FIELDS = ("issuer", "client_id", "client_secret", "scopes", "public_url", "groups_claim")
_CLAIM_RE = re.compile(r"^[A-Za-z0-9_.:\-/]{1,100}$")


# Models ------------------------------------------------------------------


class AuthUser(BaseModel):
    subject: str
    name: str
    email: str
    groups: list[str]
    expires_at: str


class AuthMe(BaseModel):
    """Whether sign-in is on, and who this is."""

    enabled: bool
    # "session" (signed in), "loopback" / "trusted-network" (let in by address),
    # or "open" (sign-in is off)
    access: str
    user: AuthUser | None = None
    # Whether "Sign out everywhere" can also end the provider's session.
    provider_logout: bool = False


class AuthSettings(BaseModel):
    """The Sign-in settings. The client secret is "***" when set."""

    enabled: bool
    complete: bool
    issuer: str
    client_id: str
    client_secret: str
    allowed_groups: str
    groups_claim: str
    scopes: str
    session_hours: int
    public_url: str
    trusted_networks: str
    redirect_uri: str
    # Settings fixed by an environment variable (read-only here), and their names.
    locked: list[str]
    env_names: dict[str, str]


class AuthSettingsUpdate(BaseModel):
    """Leave a field out (or null) to keep it. A blank or "***" secret keeps the stored one."""

    issuer: str | None = None
    client_id: str | None = None
    client_secret: str | None = None
    clear_client_secret: bool = False
    allowed_groups: str | None = None
    groups_claim: str | None = None
    scopes: str | None = None
    session_hours: int | None = Field(default=None, ge=1, le=MAX_SESSION_HOURS)
    public_url: str | None = None
    trusted_networks: str | None = None


class AuthTestResult(BaseModel):
    ok: bool
    discovery_url: str
    issuer: str | None = None
    # "accepted", "rejected" or "unchecked"
    credentials: str
    end_session: bool
    problems: list[str]
    notes: list[str]


class AuthRedirect(BaseModel):
    redirect: str


class LogoutRequest(BaseModel):
    # Also end the session at the provider, where it offers that.
    everywhere: bool = False


# Helpers -----------------------------------------------------------------


def _settings_view(config: AuthConfig, request: Request) -> AuthSettings:
    return AuthSettings(
        enabled=config.enabled,
        complete=config.complete,
        issuer=config.issuer,
        client_id=config.client_id,
        client_secret=MASK if config.client_secret else "",
        allowed_groups=", ".join(config.allowed_groups),
        groups_claim=config.groups_claim,
        scopes=config.scopes,
        session_hours=config.session_hours,
        public_url=config.public_url,
        trusted_networks=", ".join(str(n) for n in config.trusted_networks),
        redirect_uri=redirect_uri(request.scope, config),
        locked=sorted(config.locked - {"session_secret"}),
        env_names={name: env for name, (_, env) in FIELDS.items() if name != "session_secret"},
    )


def _set_session_cookie(response, value: str, request: Request, config: AuthConfig) -> None:
    response.set_cookie(
        sessions.SESSION_COOKIE,
        value,
        max_age=config.session_hours * 3600,
        path="/",
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )


def _clear_flow_cookie(response, request: Request, config: AuthConfig) -> None:
    response.delete_cookie(
        sessions.FLOW_COOKIE,
        path=sessions.FLOW_COOKIE_PATH,
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )


async def _start_flow(request: Request, config: AuthConfig, *, mode: str, next_path: str):
    """The provider's authorization URL and the flow cookie value for a new sign-in."""
    secret = await auth_config.ensure_session_secret()
    client = provider.client_for(config)
    flow: dict[str, Any] = {}
    request.scope["session"] = flow  # where Authlib keeps state, nonce and the PKCE verifier
    callback = redirect_uri(request.scope, config)
    authorization = await client.create_authorization_url(callback)
    await client.save_authorize_data(request, redirect_uri=callback, **authorization)
    for key, value in flow.items():
        if key.startswith("_state_") and isinstance(value, dict):
            # The full URL is not needed back and would double the cookie.
            value.get("data", {}).pop("url", None)
    flow.update({"next": next_path, "mode": mode, "pk": config.provider_key})
    return authorization["url"], sessions.dump_flow(secret, flow)


def _flow_redirect(url: str, cookie: str, request: Request, config: AuthConfig, *, as_json=False):
    if as_json:
        response = JSONResponse({"redirect": url})
    else:
        response = RedirectResponse(url, status_code=302)
    response.set_cookie(
        sessions.FLOW_COOKIE,
        cookie,
        max_age=sessions.FLOW_MAX_AGE,
        path=sessions.FLOW_COOKIE_PATH,
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )
    response.headers["Cache-Control"] = "no-store"
    return response


def _failed(target: str, request: Request, config: AuthConfig) -> RedirectResponse:
    response = RedirectResponse(target, status_code=302)
    _clear_flow_cookie(response, request, config)
    response.headers["Cache-Control"] = "no-store"
    return response


def _caller(request: Request) -> sessions.SignedInUser | None:
    info = request.scope.get(SCOPE_KEY) or {}
    return info.get("user")


# Sign in / out -----------------------------------------------------------


@router.get("/me", response_model=AuthMe, responses={401: {"description": "Not signed in"}})
async def me(request: Request) -> AuthMe:
    """Whether sign-in is on and who is signed in; 401 when it is on and nobody is."""
    config = auth_config.current()
    if not auth_config.is_enabled():
        return AuthMe(enabled=False, access="open")
    info = request.scope.get(SCOPE_KEY) or {}
    access = info.get("access")
    if access is None:
        raise HTTPException(status_code=401, detail="Sign-in required")
    user = info.get("user")
    can_end = False
    if user is not None and user.id_token:
        try:
            metadata = await provider.client_for(config).load_server_metadata()
            can_end = bool(metadata.get("end_session_endpoint"))
        except Exception:  # noqa: BLE001 — only decides whether to offer a button
            can_end = False
    return AuthMe(
        enabled=True,
        access=access,
        user=AuthUser(**user.public()) if user is not None else None,
        provider_logout=can_end,
    )


@router.get("/login", include_in_schema=True, response_class=RedirectResponse)
async def login(request: Request, next: str | None = Query(default=None)):  # noqa: A002
    """Start a sign-in at the provider; comes back to ``next`` (a path on this site)."""
    config = auth_config.current()
    target = safe_next(next)
    if not auth_config.is_enabled():
        return RedirectResponse(target, status_code=302)
    if not config.complete:
        return JSONResponse(
            {"detail": "Sign-in is on but not set up. See docs/sign-in.md to get back in."},
            status_code=503,
        )
    if not on_public_origin(request.scope, config):
        # The flow cookie must be set on the host the provider returns to.
        return RedirectResponse(
            config.public_origin + "/api/auth/login?next=" + _quote(target), status_code=302
        )
    try:
        url, cookie = await _start_flow(request, config, mode="sign-in", next_path=target)
    except Exception as exc:  # noqa: BLE001 — the provider is down or misconfigured
        logger.exception(
            "Sign-in: couldn't start at the provider: %s", sanitize_log_value(repr(exc))
        )
        return JSONResponse(
            {"detail": "Couldn't reach the sign-in provider. Try again shortly."},
            status_code=502,
        )
    return _flow_redirect(url, cookie, request, config)


def _quote(value: str) -> str:
    from urllib.parse import quote

    return quote(value, safe="")


@router.get("/callback", include_in_schema=True, response_class=RedirectResponse)
async def callback(request: Request):
    """Where the provider sends the browser back. Finishes the sign-in (or the enable)."""
    config = auth_config.current()
    secret = await auth_config.ensure_session_secret()
    flow = sessions.load_flow(secret, request.cookies.get(sessions.FLOW_COOKIE))
    mode = (flow or {}).get("mode", "sign-in")
    enabling = mode == "enable"
    failed = ENABLE_FAILED if enabling else SIGNED_OUT_PATH + "?reason=failed"
    if flow is None:
        logger.warning("Sign-in: callback without a valid flow cookie (expired or another browser)")
        return _failed(SIGNED_OUT_PATH + "?reason=expired", request, config)
    if not enabling and not auth_config.is_enabled():
        return _failed(safe_next(flow.get("next")), request, config)
    if flow.get("pk") != config.provider_key or not config.complete:
        logger.warning("Sign-in: the provider settings changed during the sign-in")
        return _failed(failed, request, config)

    client = provider.client_for(config)
    request.scope["session"] = flow
    try:
        token = await client.authorize_access_token(request)
        claims = await provider.claims_from_token(client, config, token)
    except Exception as exc:  # noqa: BLE001 — every failure ends the same way
        logger.warning("Sign-in failed at the callback: %s", sanitize_log_value(repr(exc))[:300])
        return _failed(failed, request, config)

    groups = provider.groups_from(claims, config.groups_claim)
    if not config.groups_allowed(groups):
        logger.warning(
            "Sign-in refused for %s: not in an allowed group",
            sanitize_log_value(str(claims.get("sub")))[:100],
        )
        return _failed(
            ENABLE_DENIED if enabling else SIGNED_OUT_PATH + "?reason=denied", request, config
        )

    if enabling:
        if "enabled" in config.locked:
            return _failed(failed, request, config)
        await auth_config.write(auth_enabled=True)
        config = await auth_config.reload()
        logger.info("Sign-in turned on after a successful sign-in")

    cookie, user = await sessions.create(
        config,
        secret,
        subject=str(claims["sub"]),
        name=provider.display_name(claims),
        email=str(claims.get("email") or ""),
        groups=groups,
        id_token=token.get("id_token"),
    )
    logger.info("Signed in: %s", sanitize_log_value(user.name)[:100])
    response = RedirectResponse(ENABLE_RETURN if enabling else safe_next(flow.get("next")), 302)
    _clear_flow_cookie(response, request, config)
    _set_session_cookie(response, cookie, request, config)
    response.headers["Cache-Control"] = "no-store"
    return response


@router.post("/logout", response_model=AuthRedirect)
async def logout(request: Request, body: LogoutRequest | None = None):
    """End this browser's session. ``everywhere`` also ends it at the provider, where offered."""
    config = auth_config.current()
    target = SIGNED_OUT_PATH if auth_config.is_enabled() else "/"
    user = None
    value = request.cookies.get(sessions.SESSION_COOKIE)
    if value:
        secret = await auth_config.ensure_session_secret()
        user = await sessions.end(config, secret, value)
    if body and body.everywhere and user is not None and config.complete:
        try:
            client = provider.client_for(config)
            metadata = await client.load_server_metadata()
            if metadata.get("end_session_endpoint"):
                result = await client.create_logout_url(
                    post_logout_redirect_uri=public_origin(request.scope, config) + SIGNED_OUT_PATH,
                    id_token_hint=user.id_token,
                    client_id=config.client_id,
                )
                target = result["url"]
        except Exception as exc:  # noqa: BLE001 — the local sign-out already happened
            logger.warning("Sign-out at the provider unavailable: %s", type(exc).__name__)
    response = JSONResponse({"redirect": target})
    response.delete_cookie(
        sessions.SESSION_COOKIE,
        path="/",
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )
    response.headers["Cache-Control"] = "no-store"
    return response


# Settings ----------------------------------------------------------------


@router.get("/settings", response_model=AuthSettings)
async def get_settings(request: Request) -> AuthSettings:
    """The Sign-in settings, with the redirect URI to give the provider."""
    return _settings_view(await auth_config.reload(), request)


@router.put("/settings", response_model=AuthSettings)
async def put_settings(body: AuthSettingsUpdate, request: Request) -> AuthSettings:
    """Save Sign-in settings. Never turns sign-in on or off."""
    config = await auth_config.reload()
    changes: dict[str, Any] = {}

    def offer(name: str, value: Any, current: Any) -> None:
        if value is None:
            return
        if name in config.locked:
            if value != current:
                env = FIELDS[name][1]
                raise HTTPException(status_code=409, detail=f"Set by {env}; change it there.")
            return
        if value != current:
            changes[name] = value

    if body.issuer is not None:
        issuer = body.issuer.strip()
        bad = check_url(issuer, what="The issuer")
        if bad:
            raise HTTPException(status_code=422, detail=bad)
        offer("issuer", issuer, config.issuer)
    if body.client_id is not None:
        offer("client_id", body.client_id.strip(), config.client_id)
    if body.clear_client_secret:
        offer("client_secret", "", config.client_secret)
    elif body.client_secret is not None and body.client_secret.strip() not in ("", MASK):
        offer("client_secret", body.client_secret.strip(), config.client_secret)
    if body.allowed_groups is not None:
        offer(
            "allowed_groups",
            ", ".join(split_list(body.allowed_groups)),
            ", ".join(config.allowed_groups),
        )
    if body.groups_claim is not None:
        claim = body.groups_claim.strip() or auth_config.DEFAULT_GROUPS_CLAIM
        if not _CLAIM_RE.match(claim):
            raise HTTPException(status_code=422, detail="The groups claim must be a claim name.")
        offer("groups_claim", claim, config.groups_claim)
    if body.scopes is not None:
        scopes = " ".join(body.scopes.replace(",", " ").split()) or auth_config.DEFAULT_SCOPES
        if "openid" not in scopes.split():
            raise HTTPException(status_code=422, detail='The scopes must include "openid".')
        offer("scopes", scopes, config.scopes)
    if body.session_hours is not None:
        offer("session_hours", body.session_hours, config.session_hours)
    if body.public_url is not None:
        public = body.public_url.strip().rstrip("/")
        bad = check_url(public, what="The public URL")
        if not bad and public:
            from urllib.parse import urlsplit

            if urlsplit(public).path not in ("", "/"):
                bad = "The public URL must be just the address Engram is opened at, with no path"
        if bad:
            raise HTTPException(status_code=422, detail=bad)
        offer("public_url", public, config.public_url)
    if body.trusted_networks is not None:
        try:
            networks = parse_networks(body.trusted_networks)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"Trusted networks: {exc}") from exc
        offer(
            "trusted_networks",
            ", ".join(str(n) for n in networks),
            ", ".join(str(n) for n in config.trusted_networks),
        )

    if config.enabled:
        blocked = [name for name in PROVIDER_FIELDS if name in changes]
        if blocked:
            raise HTTPException(
                status_code=409, detail="Turn sign-in off before changing the provider settings."
            )
        caller = _caller(request)
        if "allowed_groups" in changes and caller is not None:
            future = AuthConfig(allowed_groups=split_list(changes["allowed_groups"]))
            if not future.groups_allowed(caller.groups):
                raise HTTPException(
                    status_code=409,
                    detail="You aren't in any of those groups, so this would sign you out.",
                )

    if changes:
        await auth_config.write(**{FIELDS[name][0]: value for name, value in changes.items()})
        provider.forget_clients()
        sessions.clear_cache()
        logger.info("Sign-in settings changed: %s", ", ".join(sorted(changes)))
    return _settings_view(await auth_config.reload(), request)


@router.post("/test", response_model=AuthTestResult)
async def test_settings(request: Request) -> AuthTestResult:
    """Check the saved settings against the provider, without a browser."""
    config = await auth_config.reload()
    result = await provider.test_connection(config, redirect_uri(request.scope, config))
    return AuthTestResult(**result)


@router.post("/enable", response_model=AuthRedirect)
async def enable(request: Request):
    """Begin turning sign-in on: test, then sign in for real. The callback switches it on."""
    config = await auth_config.reload()
    if "enabled" in config.locked:
        raise HTTPException(
            status_code=409, detail=f"Set by {FIELDS['enabled'][1]}; change it there."
        )
    if config.enabled:
        raise HTTPException(status_code=409, detail="Sign-in is already on.")
    if not config.complete:
        raise HTTPException(status_code=400, detail="Set the issuer and the client ID first.")
    if not on_public_origin(request.scope, config):
        raise HTTPException(
            status_code=409,
            detail=f"Open Engram at {config.public_url} to turn sign-in on.",
        )
    result = await provider.test_connection(config, redirect_uri(request.scope, config))
    if not result["ok"]:
        raise HTTPException(
            status_code=400, detail="The test failed: " + " ".join(result["problems"])
        )
    try:
        url, cookie = await _start_flow(request, config, mode="enable", next_path=ENABLE_RETURN)
    except Exception as exc:  # noqa: BLE001
        logger.exception(
            "Sign-in: couldn't start at the provider: %s", sanitize_log_value(repr(exc))
        )
        raise HTTPException(status_code=502, detail="Couldn't reach the sign-in provider.") from exc
    return _flow_redirect(url, cookie, request, config, as_json=True)


@router.post("/disable", response_model=AuthSettings)
async def disable(request: Request) -> AuthSettings:
    """Turn sign-in off and end every session."""
    config = await auth_config.reload()
    if "enabled" in config.locked:
        raise HTTPException(
            status_code=409, detail=f"Set by {FIELDS['enabled'][1]}; change it there."
        )
    await auth_config.write(auth_enabled=False)
    await sessions.end_all()
    logger.info("Sign-in turned off")
    return _settings_view(await auth_config.reload(), request)
