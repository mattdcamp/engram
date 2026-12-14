"""``/api/auth/*``: sign in, sign out, who am I, and the Sign-in settings.

Turning sign-in on can't lock anyone out: ``POST /api/auth/enable`` runs the
connection test, then sends the browser through a real sign-in with the saved
settings, and only the callback of that sign-in switches it on (and only when
the user who signed in is allowed by the group rule). If anything fails,
sign-in stays off. ``PUT /api/auth/settings`` never changes the switch, and
while sign-in is on it refuses changes to the provider settings (turn it off
first) and to the allowed groups when they would shut out the person making
the change.

Who may change them:

- Every settings route needs ``require_localhost_or_lan`` (loopback, or any
  peer once LAN access is on), like the other routes that make the server
  send requests.
- While sign-in is off, saving settings and turning it on also need proof of
  owning the server: the request comes from this machine (the loopback
  bypass: loopback peer, loopback or IP Host, not proxied), or it carries the
  setup code Engram writes to its own log (``app.auth.setup_code``).
- While it is on, every change (and turning it off) needs the loopback bypass
  or a signed-in user in the admin groups (blank: anyone allowed in).
"""

from __future__ import annotations

import logging
import re
from dataclasses import replace
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from app.api.guards import require_localhost_or_lan
from app.auth import config as auth_config
from app.auth import provider, sessions, setup_code
from app.auth.config import (
    FIELDS,
    MAX_SESSION_HOURS,
    SIGNED_OUT_PATH,
    AuthConfig,
    check_url,
    parse_networks,
    split_list,
)
from app.auth.middleware import SCOPE_KEY, bypass_reason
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
ENABLE_NOT_ADMIN = "/settings?sign_in=not_admin"
# Settings that pick the provider, client or redirect URI. Changing one while
# sign-in is on could leave nobody able to sign in, so it must be off first.
PROVIDER_FIELDS = ("issuer", "client_id", "client_secret", "scopes", "public_url", "groups_claim")
NEEDS_SETUP_CODE = (
    "Enter the setup code from Engram's log. Settings can ask Engram to write one there."
)
NOT_ADMIN = (
    "Only an admin can change the sign-in settings while sign-in is on: someone in the "
    "admin groups (or, with none set, anyone allowed in), or a request from Engram's own machine."
)
ALLOW_EVERYONE = (
    "No allowed groups are set, so everyone with an account at the provider could sign in. "
    "Set the allowed groups, or confirm that this is what you want."
)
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
    admin_groups: str
    groups_claim: str
    scopes: str
    session_hours: int
    public_url: str
    trusted_networks: str
    # Signed 12-hour links to one track's stream and playlist, for media players.
    media_links: bool
    redirect_uri: str
    # Settings fixed by an environment variable (read-only here), and their names.
    locked: list[str]
    env_names: dict[str, str]
    # Saving and turning on need the setup code from the log (sign-in is off and
    # this request isn't from Engram's own machine).
    setup_code_needed: bool
    # Whether this caller may change anything (while on: an admin, or loopback).
    can_change: bool


class AuthSettingsUpdate(BaseModel):
    """Leave a field out (or null) to keep it. A blank or "***" secret keeps the stored one."""

    issuer: str | None = None
    client_id: str | None = None
    client_secret: str | None = None
    clear_client_secret: bool = False
    allowed_groups: str | None = None
    admin_groups: str | None = None
    groups_claim: str | None = None
    scopes: str | None = None
    session_hours: int | None = Field(default=None, ge=1, le=MAX_SESSION_HOURS)
    public_url: str | None = None
    trusted_networks: str | None = None
    media_links: bool | None = None
    # While off (and not from this machine): the code from Engram's log.
    setup_code: str | None = None
    # Confirms that blank allowed groups (while on) mean everyone at the provider.
    allow_everyone: bool = False


class EnableRequest(BaseModel):
    # The code from Engram's log; not needed from Engram's own machine.
    setup_code: str | None = None
    # Confirms that blank allowed groups mean everyone with an account at the provider.
    allow_everyone: bool = False


class SetupCodeIssued(BaseModel):
    detail: str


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


def _from_this_machine(request: Request) -> bool:
    """The loopback bypass: a direct loopback request addressed to a loopback or IP host."""
    return bypass_reason(request.scope, auth_config.current()) == "loopback"


def _may_change(config: AuthConfig, request: Request) -> bool:
    if not config.enabled or _from_this_machine(request):
        return True
    caller = _caller(request)
    return caller is not None and config.is_admin(caller.groups)


def _require_admin(config: AuthConfig, request: Request) -> None:
    """While sign-in is on: 403 unless loopback or a signed-in admin."""
    if not _may_change(config, request):
        raise HTTPException(status_code=403, detail=NOT_ADMIN)


def _require_owner(request: Request, code: str | None) -> None:
    """While sign-in is off: 403 unless from this machine or with the setup code."""
    if _from_this_machine(request):
        return
    try:
        if setup_code.check(code):
            return
    except setup_code.TooManyTries as exc:
        raise HTTPException(
            status_code=429, detail="Too many wrong setup codes. Wait a minute and try again."
        ) from exc
    raise HTTPException(status_code=403, detail=NEEDS_SETUP_CODE)


def _public_url_fit(public_url: str) -> bool:
    """Whether sign-in may be turned on with this public URL.

    It must be set, for every caller, so that cookies and the redirect URI
    don't depend on whichever host the enable request came in on. It must be
    https, unless its own host is this machine (a purely local install).
    """
    if not public_url:
        return False
    from urllib.parse import urlsplit

    from app.api.guards import is_loopback

    parts = urlsplit(public_url)
    host = (parts.hostname or "").lower()
    if parts.scheme == "https":
        return True
    return is_loopback(host) or host == "localhost" or host.endswith(".localhost")


def _settings_view(config: AuthConfig, request: Request) -> AuthSettings:
    return AuthSettings(
        enabled=config.enabled,
        complete=config.complete,
        issuer=config.issuer,
        client_id=config.client_id,
        client_secret=MASK if config.client_secret else "",
        allowed_groups=", ".join(config.allowed_groups),
        admin_groups=", ".join(config.admin_groups),
        groups_claim=config.groups_claim,
        scopes=config.scopes,
        session_hours=config.session_hours,
        public_url=config.public_url,
        trusted_networks=", ".join(str(n) for n in config.trusted_networks),
        media_links=config.media_links,
        redirect_uri=redirect_uri(request.scope, config),
        locked=sorted(config.locked - {"session_secret"}),
        env_names={name: env for name, (_, env) in FIELDS.items() if name != "session_secret"},
        setup_code_needed=not config.enabled and not _from_this_machine(request),
        can_change=_may_change(config, request),
    )


def _set_session_cookie(response, value: str, request: Request, config: AuthConfig) -> None:
    response.set_cookie(
        sessions.session_cookie_name(request.scope, config),
        value,
        max_age=config.session_hours * 3600,
        path="/",
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )


def _clear_flow_cookie(response, request: Request, config: AuthConfig) -> None:
    name, path = sessions.flow_cookie(request.scope, config)
    response.delete_cookie(
        name,
        path=path,
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )


async def _start_flow(request: Request, config: AuthConfig, *, mode: str, next_path: str):
    """The provider's authorization URL and the flow cookie value for a new sign-in."""
    secret = await auth_config.ensure_session_secret()
    client = provider.client_for(config)
    await provider.checked_metadata(client, config)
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
    name, path = sessions.flow_cookie(request.scope, config)
    response.set_cookie(
        name,
        cookie,
        max_age=sessions.FLOW_MAX_AGE,
        path=path,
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
            metadata = await provider.checked_metadata(provider.client_for(config), config)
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
    except provider.ProviderRefused as exc:
        logger.error("Sign-in: the provider's settings are refused: %s", exc)
        return JSONResponse(
            {"detail": "The sign-in provider's settings are refused. Run the test in Settings."},
            status_code=502,
        )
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
    # Never makes a secret: /login and /enable made one before sending the
    # browser off, so without one there is no flow to finish.
    secret = auth_config.existing_session_secret()
    raw_flow = request.cookies.get(sessions.flow_cookie(request.scope, config)[0])
    flow = sessions.load_flow(secret, raw_flow) if secret and raw_flow else None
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
    # The nonce sent with this sign-in, read before Authlib clears the state.
    nonce = provider.flow_nonce(flow, request.query_params.get("state"))
    request.scope["session"] = flow
    try:
        metadata = await provider.checked_metadata(client, config)
        claims_options = provider.id_token_claims_options(metadata, config)
        token = await client.authorize_access_token(request, claims_options=claims_options)
        verified = await provider.verify_id_token(client, token, nonce, claims_options)
        claims = await provider.claims_from_token(client, config, token, verified)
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
        if not config.is_admin(groups):
            # Whoever turns it on must be able to change it (and turn it off) later.
            logger.warning(
                "Sign-in not turned on: %s isn't in the admin groups",
                sanitize_log_value(str(claims.get("sub")))[:100],
            )
            return _failed(ENABLE_NOT_ADMIN, request, config)
        await auth_config.write(auth_enabled=True)
        # On in memory first, from the value just written: if reading the
        # settings back fails, the switch still matches the database (on).
        auth_config.mark_enabled()
        try:
            config = await auth_config.reload()
        except Exception:  # noqa: BLE001 — stays on (fail closed)
            logger.exception("Sign-in turned on, but reading the settings back failed")
            config = auth_config.current()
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
    enabled = auth_config.is_enabled()
    target = SIGNED_OUT_PATH if enabled else "/"
    user = None
    name = sessions.session_cookie_name(request.scope, config)
    value = request.cookies.get(name)
    secret = auth_config.existing_session_secret()
    if value and enabled and secret:
        # (While off there are no sessions: turning it off ended them all.
        # Nothing is looked up, so no secret is made just for this.)
        user = await sessions.end(config, secret, value)
    if body and body.everywhere and user is not None and config.complete:
        try:
            client = provider.client_for(config)
            metadata = await provider.checked_metadata(client, config)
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
        name,
        path="/",
        httponly=True,
        secure=is_https(request.scope, config),
        samesite="lax",
    )
    response.headers["Cache-Control"] = "no-store"
    return response


# Settings ----------------------------------------------------------------

_GUARDED = [Depends(require_localhost_or_lan)]


@router.get("/settings", response_model=AuthSettings, dependencies=_GUARDED)
async def get_settings(request: Request) -> AuthSettings:
    """The Sign-in settings, with the redirect URI to give the provider."""
    return _settings_view(await auth_config.reload(), request)


@router.post("/setup-code", response_model=SetupCodeIssued, dependencies=_GUARDED)
async def ask_for_setup_code(request: Request) -> SetupCodeIssued:
    """Write the setup code to Engram's log (the same one again while it lasts)."""
    config = await auth_config.reload()
    if config.enabled:
        raise HTTPException(status_code=409, detail="Sign-in is on: no setup code is needed.")
    peer = request.client.host if request.client else "unknown"
    setup_code.issue(asked_by=sanitize_log_value(peer)[:60])
    return SetupCodeIssued(
        detail="Engram wrote a setup code to its log. It lasts 30 minutes.",
    )


@router.put("/settings", response_model=AuthSettings, dependencies=_GUARDED)
async def put_settings(body: AuthSettingsUpdate, request: Request) -> AuthSettings:
    """Save Sign-in settings. Never turns sign-in on or off."""
    config = await auth_config.reload()
    if config.enabled:
        _require_admin(config, request)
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
        bad = check_url(issuer, what="The issuer") or provider.check_host(issuer, what="The issuer")
        if bad:
            raise HTTPException(status_code=422, detail=bad)
        offer("issuer", issuer, config.issuer)
    if body.client_id is not None:
        offer("client_id", body.client_id.strip(), config.client_id)
    new_secret = (body.client_secret or "").strip()
    secret_sent = not body.clear_client_secret and new_secret not in ("", MASK)
    if body.clear_client_secret:
        offer("client_secret", "", config.client_secret)
    elif secret_sent:
        offer("client_secret", new_secret, config.client_secret)
    if body.allowed_groups is not None:
        offer(
            "allowed_groups",
            ", ".join(split_list(body.allowed_groups)),
            ", ".join(config.allowed_groups),
        )
    if body.admin_groups is not None:
        offer(
            "admin_groups",
            ", ".join(split_list(body.admin_groups)),
            ", ".join(config.admin_groups),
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
            raise HTTPException(status_code=422, detail=f"Trusted networks: {exc}.") from exc
        offer(
            "trusted_networks",
            ", ".join(str(n) for n in networks),
            ", ".join(str(n) for n in config.trusted_networks),
        )
    if body.media_links is not None:
        offer("media_links", body.media_links, config.media_links)

    if ("issuer" in changes or "client_id" in changes) and config.client_secret:
        # The stored secret belongs to the old provider and client: never send
        # it to a new one. It goes unless a new secret comes with the change.
        if "client_secret" in config.locked:
            raise HTTPException(
                status_code=409,
                detail=f"The client secret is set by {FIELDS['client_secret'][1]}; "
                "change the issuer and client ID there too.",
            )
        if secret_sent:
            changes["client_secret"] = new_secret
        else:
            changes.setdefault("client_secret", "")

    if config.enabled:
        blocked = [name for name in PROVIDER_FIELDS if name in changes]
        if blocked:
            raise HTTPException(
                status_code=409, detail="Turn sign-in off before changing the provider settings."
            )
        future = replace(
            config,
            allowed_groups=split_list(
                changes.get("allowed_groups", ",".join(config.allowed_groups))
            ),
            admin_groups=split_list(changes.get("admin_groups", ",".join(config.admin_groups))),
        )
        if "allowed_groups" in changes and not future.allowed_groups and not body.allow_everyone:
            raise HTTPException(status_code=409, detail=ALLOW_EVERYONE)
        caller = _caller(request)
        if caller is not None and not _from_this_machine(request):
            if not future.groups_allowed(caller.groups):
                raise HTTPException(
                    status_code=409,
                    detail="You aren't in any of those groups, so this would sign you out.",
                )
            if not future.is_admin(caller.groups):
                raise HTTPException(
                    status_code=409,
                    detail="You aren't in any of the admin groups, so you couldn't change "
                    "these settings again.",
                )
    elif changes:
        _require_owner(request, body.setup_code)

    if changes:
        await auth_config.write(**{FIELDS[name][0]: value for name, value in changes.items()})
        provider.forget_clients()
        sessions.clear_cache()
        logger.info("Sign-in settings changed: %s", ", ".join(sorted(changes)))
    return _settings_view(await auth_config.reload(), request)


@router.post("/test", response_model=AuthTestResult, dependencies=_GUARDED)
async def test_settings(request: Request) -> AuthTestResult:
    """Check the saved settings against the provider, without a browser."""
    config = await auth_config.reload()
    if config.enabled:
        _require_admin(config, request)
    result = await provider.test_connection(config, redirect_uri(request.scope, config))
    return AuthTestResult(**result)


@router.post("/enable", response_model=AuthRedirect, dependencies=_GUARDED)
async def enable(request: Request, body: EnableRequest | None = None):
    """Begin turning sign-in on: test, then sign in for real. The callback switches it on."""
    body = body or EnableRequest()
    config = await auth_config.reload()
    if "enabled" in config.locked:
        raise HTTPException(
            status_code=409, detail=f"Set by {FIELDS['enabled'][1]}; change it there."
        )
    if config.enabled:
        raise HTTPException(status_code=409, detail="Sign-in is already on.")
    if not config.complete:
        raise HTTPException(status_code=400, detail="Set the issuer and the client ID first.")
    _require_owner(request, body.setup_code)
    if not _public_url_fit(config.public_url):
        raise HTTPException(
            status_code=409,
            detail="Set the public URL to the https:// address people open Engram at first "
            "(http is fine only for an address on this machine, such as http://localhost:8000). "
            "Cookies and the provider's redirect use it.",
        )
    if not on_public_origin(request.scope, config):
        raise HTTPException(
            status_code=409,
            detail=f"Open Engram at {config.public_url} to turn sign-in on.",
        )
    if not config.allowed_groups and not body.allow_everyone:
        raise HTTPException(status_code=409, detail=ALLOW_EVERYONE)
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


@router.post("/disable", response_model=AuthSettings, dependencies=_GUARDED)
async def disable(request: Request) -> AuthSettings:
    """Turn sign-in off and end every session."""
    config = await auth_config.reload()
    if "enabled" in config.locked:
        raise HTTPException(
            status_code=409, detail=f"Set by {FIELDS['enabled'][1]}; change it there."
        )
    if not config.enabled:
        return _settings_view(config, request)
    _require_admin(config, request)
    await auth_config.write(auth_enabled=False)
    await sessions.end_all()
    logger.info("Sign-in turned off")
    return _settings_view(await auth_config.reload(), request)
