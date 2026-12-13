"""The OpenID Connect provider: an Authlib client, the user's claims, the connection test.

Authlib (``authlib.integrations.starlette_client``) does the protocol:
discovery, the authorization-code flow with PKCE (S256), state and nonce, the
token exchange, and ID-token validation (signature against the provider's
JWKS, issuer, audience, expiry, nonce). This module only builds the client
from the settings in force and reads the user out of the result, and checks
the provider's discovery document before Authlib uses it (``checked_metadata``):

- the ``issuer`` it states must be the configured one,
- it must publish ``jwks_uri`` and sign ID tokens with a public-key algorithm
  (RS*, PS*, ES*, EdDSA): the list of algorithms Authlib accepts is cut down
  to those, so an HS256 token signed with the client secret (or ``alg: none``)
  is refused even if the provider advertises it,
- no endpoint may point at a link-local address or a cloud metadata host,
  and server-side endpoints must be https when the issuer is,
- keys inlined in the document are dropped: they are always fetched from
  ``jwks_uri``.

Redirects are never followed (httpx2's default, and the connection test's).
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import secrets
import socket
from typing import Any
from urllib.parse import urlsplit

import httpx2
from authlib.integrations.starlette_client import OAuth

from app.auth.config import DISCOVERY_SUFFIX, AuthConfig, check_url
from app.core.security import _LOCAL_AI_DENIED_HOSTS, _ip_and_embedded_ipv4

logger = logging.getLogger(__name__)

CLIENT_NAME = "engram"
TIMEOUT_SECONDS = 10.0
# ID-token signatures Engram accepts: public-key ones only.
ASYMMETRIC_ALGS = frozenset(
    {"RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"}
)
ENDPOINTS = (
    "authorization_endpoint",
    "token_endpoint",
    "userinfo_endpoint",
    "jwks_uri",
    "end_session_endpoint",
)
# Fetched by the server itself (the rest only send the browser somewhere).
SERVER_SIDE_ENDPOINTS = ("token_endpoint", "userinfo_endpoint", "jwks_uri")
_CHECKED = "_engram_checked"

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


class ProviderRefused(Exception):
    """The provider's discovery document fails Engram's checks. The message is safe to show."""


def check_host(url: str, *, what: str) -> str | None:
    """Why ``url`` points somewhere a provider never is (metadata, link-local), or None."""
    try:
        host = (urlsplit(url).hostname or "").lower().rstrip(".")
    except ValueError:
        return f"{what} is not a URL"
    if not host:
        return f"{what} has no host"
    if host in _LOCAL_AI_DENIED_HOSTS:
        return f"{what} points at a cloud metadata address"
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return None
    if _bad_address(addr):
        return f"{what} points at a link-local or reserved address"
    return None


def _bad_address(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return any(
        candidate.is_link_local
        or candidate.is_unspecified
        or candidate.is_multicast
        or str(candidate) in _LOCAL_AI_DENIED_HOSTS
        for candidate in _ip_and_embedded_ipv4(addr)
    )


async def _resolve(host: str) -> list[str]:
    """The addresses ``host`` resolves to (tests replace this; no network there)."""
    loop = asyncio.get_running_loop()
    infos = await asyncio.wait_for(
        loop.getaddrinfo(host, None, type=socket.SOCK_STREAM), TIMEOUT_SECONDS
    )
    return [str(info[4][0]) for info in infos]


async def resolved_problems(urls: dict[str, str]) -> list[str]:
    """``check_host`` for every address each URL's host name resolves to.

    A name that doesn't resolve is left to fail when it is used. The
    connection is not pinned to the checked address, so this narrows the
    window rather than closing it (a name could change between the check and
    the request).
    """
    problems: list[str] = []
    for what, url in urls.items():
        try:
            host = (urlsplit(url).hostname or "").lower().rstrip(".")
        except ValueError:
            continue
        if not host:
            continue
        try:
            ipaddress.ip_address(host)
            continue  # a literal: check_host has seen it
        except ValueError:
            pass
        try:
            addresses = await _resolve(host)
        except (OSError, TimeoutError, UnicodeError):
            continue
        for raw in addresses:
            try:
                addr = ipaddress.ip_address(raw.split("%", 1)[0])
            except ValueError:
                continue
            if _bad_address(addr):
                problems.append(f"{what} resolves to a link-local or metadata address.")
                break
    return problems


def _endpoint_urls(metadata: dict[str, Any]) -> dict[str, str]:
    return {
        f"The provider's {key}": metadata[key]
        for key in ENDPOINTS
        if isinstance(metadata.get(key), str)
    }


def _plain_url(value: Any) -> bool:
    """An http(s) URL with a host and no user name or password (a query is fine)."""
    if not isinstance(value, str):
        return False
    try:
        parts = urlsplit(value)
    except ValueError:
        return False
    return (
        parts.scheme in ("http", "https")
        and bool(parts.hostname)
        and not (parts.username or parts.password)
    )


def _same_issuer(stated: Any, config: AuthConfig) -> bool:
    want = config.issuer.strip().removesuffix(DISCOVERY_SUFFIX).rstrip("/")
    return isinstance(stated, str) and stated.rstrip("/") == want


def metadata_problems(metadata: dict[str, Any], config: AuthConfig) -> list[str]:
    """What is wrong with a discovery document, in fixed words (nothing echoed from it)."""
    problems: list[str] = []
    for key in ("issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"):
        if not metadata.get(key):
            problems.append(f"The discovery document has no {key}.")
    if problems:
        return problems
    if not _same_issuer(metadata["issuer"], config):
        problems.append(
            "The provider states a different issuer from the one set here. Copy the issuer "
            "from the provider's settings exactly."
        )
    issuer_https = config.issuer.strip().startswith("https://")
    for key in ENDPOINTS:
        value = metadata.get(key)
        if value is None:
            continue
        if not _plain_url(value):
            problems.append(f"The provider's {key} is not a usable URL.")
            continue
        bad = check_host(value, what=f"The provider's {key}")
        if bad:
            problems.append(bad + ".")
        elif key in SERVER_SIDE_ENDPOINTS and issuer_https and not value.startswith("https://"):
            problems.append(f"The provider's {key} must be https, like the issuer.")
    algs = metadata.get("id_token_signing_alg_values_supported")
    if isinstance(algs, list) and algs and not ASYMMETRIC_ALGS.intersection(algs):
        problems.append(
            "The provider signs ID tokens only with a shared secret (or not at all). Choose a "
            "signing key on the provider (in Authentik: the provider's Signing Key)."
        )
    return problems


async def checked_metadata(client, config: AuthConfig) -> dict[str, Any]:
    """The provider's discovery document, checked (see the module docstring).

    Raises ``ProviderRefused``. Authlib caches the document on the client, so
    the checks and the trimming run once per client.
    """
    if not client.server_metadata.get(_CHECKED):
        # Before the discovery document is fetched from the issuer.
        problems = await resolved_problems({"The issuer": config.discovery_url})
        if problems:
            raise ProviderRefused(" ".join(problems))
    metadata = await client.load_server_metadata()
    if metadata.get(_CHECKED):
        return metadata
    problems = metadata_problems(metadata, config) or await resolved_problems(
        _endpoint_urls(metadata)
    )
    if problems:
        raise ProviderRefused(" ".join(problems))
    algs = metadata.get("id_token_signing_alg_values_supported")
    if isinstance(algs, list) and algs:
        metadata["id_token_signing_alg_values_supported"] = [
            alg for alg in algs if alg in ASYMMETRIC_ALGS
        ]
    else:
        metadata["id_token_signing_alg_values_supported"] = ["RS256"]
    metadata.pop("jwks", None)
    metadata[_CHECKED] = True
    return metadata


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


def id_token_claims_options(metadata: dict[str, Any], config: AuthConfig) -> dict[str, Any]:
    """What Authlib must check in the ID token's claims.

    Authlib checks ``iss`` against the discovery document by default but not
    ``aud`` (only ``azp``): without this a token the provider issued for
    another audience would be taken.
    """
    return {
        "iss": {"essential": True, "values": [metadata["issuer"]]},
        "aud": {"essential": True, "values": [config.client_id]},
    }


def _audiences(claims: dict[str, Any]) -> list[str]:
    aud = claims.get("aud")
    if isinstance(aud, str):
        return [aud]
    return [a for a in aud if isinstance(a, str)] if isinstance(aud, list) else []


def flow_nonce(flow: dict[str, Any], state: str | None) -> str | None:
    """The nonce Authlib saved for this sign-in's ``state`` (read before it clears it)."""
    if not state:
        return None
    entry = flow.get(f"_state_{CLIENT_NAME}_{state}")
    data = entry.get("data") if isinstance(entry, dict) else None
    nonce = data.get("nonce") if isinstance(data, dict) else None
    return nonce if isinstance(nonce, str) and nonce else None


async def verify_id_token(
    client, token: dict[str, Any], nonce: str | None, claims_options: dict[str, Any]
) -> dict[str, Any]:
    """The ID token's claims, verified here (signature, iss, aud, exp, nonce).

    Done explicitly rather than trusting ``token["userinfo"]``: Authlib fills
    that in only when it took its ID-token path, and a token response could
    carry a ``userinfo`` object of its own, unsigned.
    """
    if not token.get("id_token"):
        # Without an ID token there is nothing signed to trust: an access
        # token and userinfo alone don't prove who signed in, or for which client.
        raise ValueError("the provider returned no ID token")
    if not nonce:
        raise ValueError("the sign-in has no nonce to check the ID token against")
    claims = await client.parse_id_token(token, nonce, claims_options=claims_options)
    if not claims:
        raise ValueError("the provider returned no valid ID token")
    return dict(claims)


async def claims_from_token(
    client, config: AuthConfig, token: dict[str, Any], verified: dict[str, Any] | None
) -> dict[str, Any]:
    """The verified ID-token claims, topped up from the userinfo endpoint when needed.

    ``verified`` comes from ``verify_id_token``; nothing else in ``token`` is
    taken as claims.

    Authentik puts the profile and email claims (groups included) in the ID
    token by default, but a provider set not to does still serve them from
    userinfo, so that is asked when the groups claim (or a name) is missing.
    Userinfo never overrides an ID-token claim, and is used only when its
    ``sub`` matches.
    """
    if not token.get("id_token") or not verified:
        raise ValueError("the provider returned no verified ID token")
    claims = dict(verified)
    if not claims.get("sub"):
        raise ValueError("the provider returned no valid ID token")
    # Checked by Authlib (id_token_claims_options) already; checked again here
    # so a change in how it is called can't quietly drop them.
    audiences = _audiences(claims)
    if config.client_id not in audiences:
        raise ValueError("the ID token is for another client")
    if len(audiences) > 1 and claims.get("azp") != config.client_id:
        # Several audiences: the token must say it was issued to this client.
        raise ValueError("the ID token has several audiences and isn't authorized for this one")
    if not _same_issuer(claims.get("iss"), config):
        raise ValueError("the ID token is from another issuer")
    missing_groups = _claim(claims, config.groups_claim) is None
    missing_name = not any(claims.get(k) for k in ("name", "preferred_username", "email"))
    if missing_groups or missing_name:
        metadata = await checked_metadata(client, config)
        if metadata.get("userinfo_endpoint"):
            try:
                extra = dict(await client.userinfo(token=token))
            except Exception as exc:  # noqa: BLE001 — optional top-up
                logger.warning(
                    "Sign-in: userinfo request failed: %s", type(exc).__name__
                )  # log only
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

    The answer uses a short fixed set of reasons: no status codes, exception
    names or text from the far end, so the test can't be used to read other
    servers. Redirects are not followed.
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
    bad = check_url(config.issuer, what="The issuer") or check_host(
        config.issuer, what="The issuer"
    )
    if not bad:
        resolved = await resolved_problems({"The issuer": config.discovery_url})
        bad = resolved[0].rstrip(".") if resolved else None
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
            logger.info("Sign-in test: discovery failed: %s", type(exc).__name__)
            problems.append("Couldn't reach the issuer.")
            return result
        if not isinstance(metadata, dict):
            problems.append(
                "The issuer didn't answer with a discovery document. Check the issuer URL."
            )
            return result
        problems.extend(metadata_problems(metadata, config))
        if not problems:
            problems.extend(await resolved_problems(_endpoint_urls(metadata)))
        if problems:
            return result
        result["issuer"] = metadata["issuer"]  # equal to the configured one (checked)
        methods = metadata.get("code_challenge_methods_supported")
        if isinstance(methods, list) and "S256" not in methods:
            problems.append("The provider doesn't offer PKCE (S256).")
        result["end_session"] = bool(metadata.get("end_session_endpoint"))

        try:
            jwks_resp = await http.get(metadata["jwks_uri"])
            jwks = jwks_resp.json() if jwks_resp.status_code == 200 else None
        except (httpx2.HTTPError, ValueError) as exc:
            logger.info("Sign-in test: keys failed: %s", type(exc).__name__)
            jwks = None
        if not isinstance(jwks, dict):
            problems.append("Couldn't read the provider's signing keys.")
        elif not jwks.get("keys"):
            problems.append(
                "The provider publishes no signing keys. In Authentik, choose a signing key "
                "on the provider."
            )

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
                body = token_resp.json()
                error = body.get("error") if isinstance(body, dict) else None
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
            logger.info("Sign-in test: token endpoint failed: %s", type(exc).__name__)
            problems.append("Couldn't reach the token endpoint.")

    result["ok"] = not problems
    return result
