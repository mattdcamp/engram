"""The effective sign-in settings: environment variables over the database.

Every setting can come from an ``ENGRAM_AUTH_*`` environment variable or from
the ``auth_*`` columns of ``app_config`` (edited in Settings). A variable that
is set and not blank wins, and the Settings screen shows that field read-only.

The middleware decides per request whether sign-in is on, so that answer is
kept in memory (``is_enabled``) instead of read from the database each time.
It is loaded at startup (``reload`` from the lifespan) and after every write
made through ``/api/auth``. With nothing loaded it is off, which keeps an app
that never ran its startup (most tests) exactly as it was before sign-in
existed. A change made to the database by hand takes effect on restart.

Getting back in when the provider is down: set ``ENGRAM_AUTH_ENABLED=false``
and restart. The variable wins over the stored switch.
"""

from __future__ import annotations

import ipaddress
import logging
import os
import secrets
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from typing import Any
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

ENV_PREFIX = "ENGRAM_AUTH_"
DISCOVERY_SUFFIX = "/.well-known/openid-configuration"
CALLBACK_PATH = "/api/auth/callback"
SIGNED_OUT_PATH = "/signed-out"

DEFAULT_GROUPS_CLAIM = "groups"
DEFAULT_SCOPES = "openid profile email"
DEFAULT_SESSION_HOURS = 168  # 7 days
MAX_SESSION_HOURS = 24 * 30
# Trusted networks skip sign-in, so none may be wider than this.
MIN_IPV4_PREFIX = 8
MIN_IPV6_PREFIX = 32

# setting name -> (app_config column, environment variable)
FIELDS: dict[str, tuple[str, str]] = {
    "enabled": ("auth_enabled", "ENGRAM_AUTH_ENABLED"),
    "issuer": ("auth_issuer", "ENGRAM_AUTH_ISSUER"),
    "client_id": ("auth_client_id", "ENGRAM_AUTH_CLIENT_ID"),
    "client_secret": ("auth_client_secret", "ENGRAM_AUTH_CLIENT_SECRET"),
    "allowed_groups": ("auth_allowed_groups", "ENGRAM_AUTH_ALLOWED_GROUPS"),
    "admin_groups": ("auth_admin_groups", "ENGRAM_AUTH_ADMIN_GROUPS"),
    "groups_claim": ("auth_groups_claim", "ENGRAM_AUTH_GROUPS_CLAIM"),
    "scopes": ("auth_scopes", "ENGRAM_AUTH_SCOPES"),
    "session_hours": ("auth_session_hours", "ENGRAM_AUTH_SESSION_HOURS"),
    "public_url": ("auth_public_base_url", "ENGRAM_AUTH_PUBLIC_URL"),
    "trusted_networks": ("auth_trusted_networks", "ENGRAM_AUTH_TRUSTED_NETWORKS"),
    "session_secret": ("auth_session_secret", "ENGRAM_AUTH_SESSION_SECRET"),
    "media_links": ("auth_media_links", "ENGRAM_AUTH_MEDIA_LINKS"),
}

_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"0", "false", "no", "off"}


def split_list(value: str | None) -> tuple[str, ...]:
    """Comma- or newline-separated items, stripped, blanks dropped, order kept."""
    if not value:
        return ()
    items = [part.strip() for chunk in value.splitlines() for part in chunk.split(",")]
    return tuple(dict.fromkeys(item for item in items if item))


def parse_networks(value: str | None) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """CIDRs (or single addresses) from a list. Raises ValueError naming a bad one.

    A network wider than /8 (IPv4) or /32 (IPv6) is refused: everyone in a
    trusted network skips sign-in, and ``0.0.0.0/0`` would be everyone at all.
    """
    networks = []
    for item in split_list((value or "").replace(" ", ",")):
        try:
            network = ipaddress.ip_network(item, strict=False)
        except ValueError as exc:
            raise ValueError(f"not a network: {item}") from exc
        if _too_wide(network):
            raise ValueError(
                f"{network} is too wide. Everyone in a trusted network skips sign-in, so "
                f"none may be wider than /{MIN_IPV4_PREFIX} (IPv4) or /{MIN_IPV6_PREFIX} (IPv6)"
            )
        networks.append(network)
    return tuple(networks)


_IPV4_MAPPED = ipaddress.ip_network("::ffff:0:0/96")


def _too_wide(network: ipaddress.IPv4Network | ipaddress.IPv6Network) -> bool:
    if network.version == 4:
        return network.prefixlen < MIN_IPV4_PREFIX
    if network.subnet_of(_IPV4_MAPPED):
        # ::ffff:a.b.c.d/n covers IPv4 addresses too (the bypass unwraps them).
        return network.prefixlen - 96 < MIN_IPV4_PREFIX
    return network.prefixlen < MIN_IPV6_PREFIX


def parse_bool(value: str) -> bool:
    """An environment switch. Anything unrecognised reads as on: fail closed."""
    text = value.strip().lower()
    if text in _TRUE:
        return True
    if text in _FALSE:
        return False
    logger.error(
        "ENGRAM_AUTH_ENABLED=%r is not true or false; treating it as true (sign-in on)",
        value[:20],
    )
    return True


def parse_off_switch(value: str, name: str) -> bool:
    """An environment switch that opens something. Anything unrecognised reads as off."""
    text = value.strip().lower()
    if text in _TRUE:
        return True
    if text not in _FALSE:
        logger.error("%s=%r is not true or false; treating it as false", name, value[:20])
    return False


def check_url(value: str, *, what: str) -> str | None:
    """Why ``value`` is not an acceptable http(s) URL for ``what``, or None."""
    if not value:
        return None
    try:
        parts = urlsplit(value)
    except ValueError:
        return f"{what} is not a URL"
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return f"{what} must be an http or https URL"
    if parts.username or parts.password:
        return f"{what} must not contain a user name or password"
    if parts.query or parts.fragment:
        return f"{what} must not have a query or fragment"
    return None


@dataclass(frozen=True)
class AuthConfig:
    """The sign-in settings in force."""

    enabled: bool = False
    issuer: str = ""
    client_id: str = ""
    client_secret: str = ""
    allowed_groups: tuple[str, ...] = ()
    # Who may change these settings (or turn sign-in off) while it is on.
    # Blank: the same people as allowed_groups.
    admin_groups: tuple[str, ...] = ()
    groups_claim: str = DEFAULT_GROUPS_CLAIM
    scopes: str = DEFAULT_SCOPES
    session_hours: int = DEFAULT_SESSION_HOURS
    public_url: str = ""
    trusted_networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = ()
    session_secret: str = ""
    # Media player links: signed, time-limited URLs for one track's stream and
    # playlist that work without a session (app.auth.media_links).
    media_links: bool = False
    # Settings whose value came from an environment variable.
    locked: frozenset[str] = field(default_factory=frozenset)

    @property
    def complete(self) -> bool:
        """Enough to talk to a provider (a public client needs no secret)."""
        return bool(self.issuer and self.client_id)

    @property
    def discovery_url(self) -> str:
        issuer = self.issuer.strip()
        if issuer.endswith(DISCOVERY_SUFFIX):
            return issuer
        return issuer.rstrip("/") + DISCOVERY_SUFFIX

    @property
    def provider_key(self) -> str:
        """Which provider and client a session belongs to."""
        return f"{self.issuer.strip().rstrip('/')} {self.client_id.strip()}"

    @property
    def public_origin(self) -> str:
        """``scheme://host[:port]`` of the configured public URL, or ""."""
        if not self.public_url:
            return ""
        parts = urlsplit(self.public_url)
        return f"{parts.scheme}://{parts.netloc}"

    def groups_allowed(self, groups: list[str] | tuple[str, ...]) -> bool:
        """Whether a user in ``groups`` may sign in (any group, case-insensitive)."""
        if not self.allowed_groups:
            return True
        wanted = {g.casefold() for g in self.allowed_groups}
        return any(str(g).casefold() in wanted for g in groups)

    def is_admin(self, groups: list[str] | tuple[str, ...]) -> bool:
        """Whether a signed-in user in ``groups`` may change the Sign-in settings."""
        if not self.groups_allowed(groups):
            return False
        if not self.admin_groups:
            return True
        wanted = {g.casefold() for g in self.admin_groups}
        return any(str(g).casefold() in wanted for g in groups)


def _env_value(environ: Mapping[str, str], name: str) -> str | None:
    value = environ.get(name)
    if value is None or not value.strip():
        return None
    return value.strip()


def resolve(row: Mapping[str, Any] | Any, environ: Mapping[str, str] | None = None) -> AuthConfig:
    """The settings from a stored ``app_config`` row (or mapping) and the environment."""
    environ = os.environ if environ is None else environ

    def stored(column: str) -> Any:
        if isinstance(row, Mapping):
            return row.get(column)
        return getattr(row, column, None)

    values: dict[str, Any] = {}
    locked = set()
    for name, (column, env_name) in FIELDS.items():
        env = _env_value(environ, env_name)
        if env is not None:
            locked.add(name)
            values[name] = env
        else:
            values[name] = stored(column)

    enabled_raw = values["enabled"]
    enabled = parse_bool(enabled_raw) if "enabled" in locked else bool(enabled_raw)
    links_raw = values["media_links"]
    media_links = (
        parse_off_switch(links_raw, FIELDS["media_links"][1])
        if "media_links" in locked
        else bool(links_raw)
    )

    try:
        hours = int(values["session_hours"] or DEFAULT_SESSION_HOURS)
    except (TypeError, ValueError):
        logger.error(
            "Sign-in session length %r is not a number of hours; using 168",
            str(values["session_hours"])[:20],
        )
        hours = DEFAULT_SESSION_HOURS
    hours = min(max(hours, 1), MAX_SESSION_HOURS)

    try:
        networks = parse_networks(values["trusted_networks"])
    except ValueError as exc:
        # Fail closed: a list that cannot be read trusts nobody.
        logger.error("Ignoring the trusted networks for sign-in: %s", exc)
        networks = ()

    return AuthConfig(
        enabled=enabled,
        issuer=(values["issuer"] or "").strip(),
        client_id=(values["client_id"] or "").strip(),
        client_secret=values["client_secret"] or "",
        allowed_groups=split_list(values["allowed_groups"]),
        admin_groups=split_list(values["admin_groups"]),
        groups_claim=(values["groups_claim"] or "").strip() or DEFAULT_GROUPS_CLAIM,
        scopes=_with_openid(values["scopes"]),
        session_hours=hours,
        public_url=(values["public_url"] or "").strip().rstrip("/"),
        trusted_networks=networks,
        session_secret=values["session_secret"] or "",
        media_links=media_links,
        locked=frozenset(locked),
    )


def _with_openid(value: str | None) -> str:
    """The scopes, always with ``openid`` (without it there is no ID token to check)."""
    scopes = " ".join((value or "").replace(",", " ").split()) or DEFAULT_SCOPES
    if "openid" not in scopes.split():
        logger.error("The sign-in scopes %r lack openid; adding it", scopes[:100])
        scopes = "openid " + scopes
    return scopes


class _State:
    """What the middleware reads on every request."""

    def __init__(self) -> None:
        self.enabled = False
        self.config = AuthConfig()


_state = _State()


def is_enabled() -> bool:
    """Whether sign-in is on, as last loaded. No I/O."""
    return _state.enabled


def current() -> AuthConfig:
    """The settings as last loaded. No I/O."""
    return _state.config


async def _row():
    from app.services.config_service import get_config

    return await get_config()


def mark_enabled() -> None:
    """Sign-in is on, in memory, before anything else is read.

    Called straight after ``auth_enabled=True`` is written, so a ``reload`` that
    then fails leaves the switch matching the database: on (fail closed).
    """
    _state.config = replace(_state.config, enabled=True)
    _state.enabled = True


async def reload() -> AuthConfig:
    """Read the settings again and make them the ones in force.

    When sign-in is on, also makes sure a session secret exists.
    """
    config = resolve(await _row())
    if config.enabled and not config.session_secret:
        config = resolve(await _row_with_secret())
    _state.config = config
    _state.enabled = config.enabled
    if config.enabled and not config.complete:
        logger.error(
            "Sign-in is on but the issuer or client id is missing: nobody can sign in. "
            "Set ENGRAM_AUTH_ENABLED=false and restart to get back in."
        )
    return config


async def _row_with_secret():
    """The stored row, after generating and saving a session secret if it has none."""
    row = await _row()
    if not row.auth_session_secret:
        await write(auth_session_secret=secrets.token_urlsafe(48))
        row = await _row()
    return row


def existing_session_secret() -> str:
    """The session secret if there is one already, else "". Never makes one."""
    config = current()
    if config.session_secret:
        return config.session_secret
    return _env_value(os.environ, FIELDS["session_secret"][1]) or ""


async def ensure_session_secret() -> str:
    """The secret that signs sign-in cookies: the variable, or the stored one (made if missing)."""
    config = current()
    if config.session_secret:
        return config.session_secret
    env = _env_value(os.environ, FIELDS["session_secret"][1])
    if env:
        return env
    row = await _row_with_secret()
    secret = row.auth_session_secret
    _state.config = resolve(row)
    _state.enabled = _state.config.enabled
    return secret


async def write(**columns: Any) -> None:
    """Store ``auth_*`` columns on the config row (not through ``update_config``).

    ``update_config`` also creates the library folders and logs every save; a
    sign-in setting has nothing to do with either.
    """
    from sqlmodel import select

    from app.models.app_config import AppConfig
    from app.services import config_service

    await config_service.get_config()  # makes the row on a fresh install
    async with config_service.async_session() as session:
        result = await session.execute(select(AppConfig).limit(1))
        row = result.scalar_one()
        for column, value in columns.items():
            if not column.startswith("auth_") or not hasattr(row, column):
                raise ValueError(f"not a sign-in setting: {column}")
            setattr(row, column, value)
        session.add(row)
        await session.commit()


def reset_for_tests() -> None:
    """Forget what was loaded (sign-in off)."""
    _state.enabled = False
    _state.config = AuthConfig()
