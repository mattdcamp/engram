"""The OpenID Connect provider: an Authlib client, the user's claims, the connection test.

Authlib (``authlib.integrations.starlette_client``) does the protocol:
discovery, the authorization-code flow with PKCE (S256), state and nonce, the
token exchange, and ID-token validation (signature against the provider's
JWKS, issuer, audience, expiry, nonce). This module only builds the client
from the settings in force and reads the user out of the result.
"""

from __future__ import annotations

import logging
import secrets
from typing import Any

import httpx2
from authlib.integrations.starlette_client import OAuth

from app.auth.config import AuthConfig, check_url

logger = logging.getLogger(__name__)

CLIENT_NAME = "engram"
TIMEOUT_SECONDS = 10.0

# Tests put an in-process provider here (an httpx2 transport, the client library
# Authlib's Starlette integration uses). Never set otherwise.
_transport: httpx2.AsyncBaseTransport | None = None
_clients: dict[tuple, Any] = {}


def set_transport_for_tests(transport: httpx2.AsyncBaseTransport | None) -> None:
    global _transport
    _transport = transport
    _clients.clear()


def _client_kwargs(config: AuthConfig) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "scope": config.scopes,
        "code_challenge_method": "S256",
        "timeout": TIMEOUT_SECONDS,
    }
    if not config.client_secret:
        # A public client: PKCE alone, no client authentication.
        kwargs["token_endpoint_auth_method"] = "none"
    if _transport is not None:
        kwargs["transport"] = _transport
    return kwargs


def client_for(config: AuthConfig):
    """The Authlib client for these settings (cached; discovery is fetched once per client)."""
    key = (config.discovery_url, config.client_id, config.client_secret, config.scopes)
    client = _clients.get(key)
    if client is None:
        oauth = OAuth()
        oauth.register(
            CLIENT_NAME,
            client_id=config.client_id,
            client_secret=config.client_secret or None,
            server_metadata_url=config.discovery_url,
            client_kwargs=_client_kwargs(config),
        )
        client = oauth.create_client(CLIENT_NAME)
        _clients.clear()  # one provider at a time
        _clients[key] = client
    return client


def forget_clients() -> None:
    _clients.clear()


def _claim(claims: dict[str, Any], path: str) -> Any:
    """A claim by name, or by dotted path into nested objects (``realm_access.roles``)."""
    if path in claims:
        return claims[path]
    value: Any = claims
    for part in path.split("."):
        if not isinstance(value, dict) or part not in value:
            return None
        value = value[part]
    return value


def groups_from(claims: dict[str, Any], claim_name: str) -> list[str]:
    """The user's groups from ``claim_name``: a list of names, or one name."""
    value = _claim(claims, claim_name)
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, list | tuple):
        return [str(item) for item in value if isinstance(item, str | int)]
    return []


def display_name(claims: dict[str, Any]) -> str:
    for key in ("name", "preferred_username", "nickname", "email"):
        value = claims.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return str(claims.get("sub", ""))


async def claims_from_token(client, config: AuthConfig, token: dict[str, Any]) -> dict[str, Any]:
    """The validated ID-token claims, topped up from the userinfo endpoint when needed.

    Authentik puts the profile and email claims (groups included) in the ID
    token by default, but a provider set not to does still serve them from
    userinfo, so that is asked when the groups claim (or a name) is missing.
    Userinfo never overrides an ID-token claim, and is used only when its
    ``sub`` matches.
    """
    claims = dict(token.get("userinfo") or {})
    if not claims.get("sub"):
        raise ValueError("the provider returned no valid ID token")
    missing_groups = _claim(claims, config.groups_claim) is None
    missing_name = not any(claims.get(k) for k in ("name", "preferred_username", "email"))
    if missing_groups or missing_name:
        metadata = await client.load_server_metadata()
        if metadata.get("userinfo_endpoint"):
            try:
                extra = dict(await client.userinfo(token=token))
            except Exception as exc:  # noqa: BLE001 — optional top-up
                logger.warning("Sign-in: userinfo request failed: %s", type(exc).__name__)
                extra = {}
            if extra.get("sub") == claims["sub"]:
                for key, value in extra.items():
                    claims.setdefault(key, value)
    return claims


async def test_connection(config: AuthConfig, redirect_uri: str) -> dict[str, Any]:
    """Check the provider without a browser: discovery, keys, and the client credentials.

    The credentials check sends the token endpoint a made-up authorization
    code. A provider answers ``invalid_grant`` once it has accepted the client
    (the code is what's wrong) and ``invalid_client`` (or 401) when it has not.
    Any other answer leaves the credentials unchecked; only a real sign-in
    proves them, which is what turning sign-in on requires anyway.
    """
    problems: list[str] = []
    notes: list[str] = []
    result: dict[str, Any] = {
        "ok": False,
        "discovery_url": config.discovery_url if config.issuer else "",
        "issuer": None,
        "credentials": "unchecked",
        "end_session": False,
        "problems": problems,
        "notes": notes,
    }
    if not config.issuer or not config.client_id:
        problems.append("Set the issuer and the client ID first.")
        return result
    bad = check_url(config.issuer, what="The issuer")
    if bad:
        problems.append(bad + ".")
        return result

    async with httpx2.AsyncClient(
        timeout=TIMEOUT_SECONDS, transport=_transport, follow_redirects=False
    ) as http:
        try:
            resp = await http.get(config.discovery_url, headers={"Accept": "application/json"})
            metadata = resp.json() if resp.status_code == 200 else None
        except (httpx2.HTTPError, ValueError) as exc:
            problems.append(f"Couldn't read {config.discovery_url}: {type(exc).__name__}.")
            return result
        if not isinstance(metadata, dict):
            problems.append(
                f"{config.discovery_url} answered {resp.status_code}, not a discovery document."
            )
            return result
        result["issuer"] = metadata.get("issuer")
        for key in ("issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"):
            if not metadata.get(key):
                problems.append(f"The discovery document has no {key}.")
        if problems:
            return result
        if str(metadata["issuer"]).rstrip("/") != config.issuer.rstrip("/").removesuffix(
            "/.well-known/openid-configuration"
        ):
            notes.append(f"The provider calls itself {metadata['issuer']}; use that as the issuer.")
        methods = metadata.get("code_challenge_methods_supported")
        if isinstance(methods, list) and "S256" not in methods:
            problems.append("The provider doesn't offer PKCE (S256).")
        result["end_session"] = bool(metadata.get("end_session_endpoint"))

        try:
            jwks = (await http.get(metadata["jwks_uri"])).json()
            if not isinstance(jwks, dict) or not jwks.get("keys"):
                problems.append(
                    "The provider publishes no signing keys. In Authentik, choose a signing key "
                    "on the provider."
                )
        except (httpx2.HTTPError, ValueError) as exc:
            problems.append(f"Couldn't read the provider's keys: {type(exc).__name__}.")

        data = {
            "grant_type": "authorization_code",
            "code": "engram-connection-test-" + secrets.token_urlsafe(12),
            "redirect_uri": redirect_uri,
        }
        auth = None
        if config.client_secret:
            auth = (config.client_id, config.client_secret)
        else:
            data["client_id"] = config.client_id
        try:
            token_resp = await http.post(metadata["token_endpoint"], data=data, auth=auth)
            try:
                error = (token_resp.json() or {}).get("error")
            except ValueError:
                error = None
            if error == "invalid_client" or token_resp.status_code == 401:
                result["credentials"] = "rejected"
                problems.append("The provider refused the client ID or secret.")
            elif error == "invalid_grant":
                result["credentials"] = "accepted"
            else:
                notes.append(
                    "The provider's answer didn't show whether the client secret is right."
                )
        except httpx2.HTTPError as exc:
            problems.append(f"Couldn't reach the token endpoint: {type(exc).__name__}.")

    result["ok"] = not problems
    return result
