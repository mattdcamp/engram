"""Built-in sign-in (app.auth) against an in-process OpenID Connect provider.

The provider is a small Starlette app reached through an httpx ASGI transport,
shaped like Authentik (issuer with a trailing slash, its endpoint paths, the
groups claim from the profile scope) and signing ID tokens with an RSA key
generated here. Authlib does the real protocol work against it: discovery,
PKCE, state and nonce, the token exchange and ID-token validation. No network,
no subprocesses, no real Authentik.
"""

from __future__ import annotations

import base64
import hashlib
import secrets
import time
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import httpx
import httpx2
import pytest
from joserfc import jwt
from joserfc.jwk import OctKey, RSAKey
from sqlmodel import select
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from app.auth import config as auth_config
from app.auth import provider, sessions, setup_code
from app.auth.middleware import SignInMiddleware
from app.auth.urls import safe_next
from app.database import get_session
from app.main import app
from app.models.app_config import AppConfig
from app.models.auth_session import AuthSession
from tests.unit.conftest import _unit_session_factory

ISSUER = "https://auth.test/application/o/engram/"
CLIENT_ID = "engram-client"
CLIENT_SECRET = "engram-secret-0123456789abcdef"
BASE = "https://rips.test"
REMOTE = ("203.0.113.5", 50123)
LOOPBACK = ("127.0.0.1", 50124)
# On https the session cookie has the __Host- prefix.
COOKIE = "__Host-engram_session"
FLOW = "__Host-engram_auth_flow"

_KEY = RSAKey.generate_key(2048, parameters={"kid": "k1", "use": "sig", "alg": "RS256"})
# Same key id, different key: a forged signature.
_OTHER_KEY = RSAKey.generate_key(2048, parameters={"kid": "k1", "use": "sig", "alg": "RS256"})


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


ALICE = {
    "sub": "alice-sub",
    "name": "Alice Example",
    "email": "alice@example.org",
    "preferred_username": "alice",
    "groups": ["Engram Admins", "family"],
}
BOB = {"sub": "bob-sub", "name": "Bob", "email": "bob@example.org", "groups": ["family"]}


class FakeProvider:
    """Just enough of an Authentik OAuth2/OpenID provider."""

    def __init__(self) -> None:
        self.codes: dict[str, dict] = {}
        self.access_tokens: dict[str, dict] = {}
        self.nonce_override: str | None = None
        self.claims_in_id_token = True
        self.client_secret = CLIENT_SECRET
        # How the ID token comes out wrong (None: right).
        self.id_token_mode: str | None = None
        # Discovery keys to change (a value of None drops the key).
        self.metadata_changes: dict = {}
        self.discovery_redirect: str | None = None
        self.seen: list[str] = []  # every URL asked for, host included
        self.extra_token_fields: dict = {}  # added to the token response as is
        self.dns: dict[str, list[str]] = {}  # host name -> addresses it "resolves" to
        inner = Starlette(
            routes=[
                Route("/application/o/engram/.well-known/openid-configuration", self.discovery),
                Route("/application/o/engram/jwks/", self.jwks),
                Route("/application/o/token/", self.token, methods=["POST"]),
                Route("/application/o/userinfo/", self.userinfo, methods=["GET", "POST"]),
            ]
        )

        async def app(scope, receive, send):
            if scope["type"] == "http":
                host = dict(scope["headers"]).get(b"host", b"").decode()
                self.seen.append(f"{host}{scope['path']}")
            await inner(scope, receive, send)

        self.app = app

    async def discovery(self, request: Request):
        if self.discovery_redirect:
            from starlette.responses import RedirectResponse

            return RedirectResponse(self.discovery_redirect, status_code=302)
        document = {
            "issuer": ISSUER,
            "authorization_endpoint": "https://auth.test/application/o/authorize/",
            "token_endpoint": "https://auth.test/application/o/token/",
            "userinfo_endpoint": "https://auth.test/application/o/userinfo/",
            "end_session_endpoint": "https://auth.test/application/o/engram/end-session/",
            "jwks_uri": "https://auth.test/application/o/engram/jwks/",
            "response_types_supported": ["code"],
            "id_token_signing_alg_values_supported": ["RS256"],
            "code_challenge_methods_supported": ["plain", "S256"],
            "token_endpoint_auth_methods_supported": [
                "client_secret_post",
                "client_secret_basic",
            ],
            "scopes_supported": ["openid", "profile", "email"],
        }
        for key, value in self.metadata_changes.items():
            if value is None:
                document.pop(key, None)
            else:
                document[key] = value
        return JSONResponse(document)

    async def jwks(self, request: Request) -> JSONResponse:
        return JSONResponse({"keys": [_KEY.as_dict(private=False)]})

    def approve(self, authorize_url: str, claims: dict) -> dict[str, str]:
        """The user signs in at the provider: returns the callback's query."""
        query = {k: v[0] for k, v in parse_qs(urlsplit(authorize_url).query).items()}
        assert query["response_type"] == "code"
        assert query["client_id"] == CLIENT_ID
        assert query["code_challenge_method"] == "S256"
        assert "openid" in query["scope"].split()
        code = secrets.token_urlsafe(16)
        self.codes[code] = {
            "redirect_uri": query["redirect_uri"],
            "challenge": query["code_challenge"],
            "nonce": query.get("nonce"),
            "claims": claims,
        }
        return {"code": code, "state": query["state"]}

    async def token(self, request: Request) -> JSONResponse:
        # (no python-multipart in the app's dependencies, so parse by hand)
        form = {k: v[0] for k, v in parse_qs((await request.body()).decode()).items()}
        client_id, secret = form.get("client_id"), form.get("client_secret")
        header = request.headers.get("authorization", "")
        if header.startswith("Basic "):
            client_id, _, secret = base64.b64decode(header[6:]).decode().partition(":")
        if client_id != CLIENT_ID or secret != self.client_secret:
            return JSONResponse({"error": "invalid_client"}, status_code=401)
        grant = self.codes.pop(form.get("code"), None)
        if grant is None or grant["redirect_uri"] != form.get("redirect_uri"):
            return JSONResponse({"error": "invalid_grant"}, status_code=400)
        verifier = form.get("code_verifier") or ""
        digest = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        if digest.rstrip(b"=").decode() != grant["challenge"]:
            return JSONResponse({"error": "invalid_grant"}, status_code=400)
        now = int(time.time())
        id_claims = {
            "iss": ISSUER,
            "aud": CLIENT_ID,
            "sub": grant["claims"]["sub"],
            "iat": now,
            "exp": now + 300,
            "auth_time": now,
            "nonce": self.nonce_override or grant["nonce"],
        }
        if self.claims_in_id_token:
            id_claims.update(grant["claims"])
        id_token = self._id_token(id_claims, now)
        access_token = secrets.token_urlsafe(16)
        self.access_tokens[access_token] = grant["claims"]
        answer = {"access_token": access_token, "token_type": "Bearer", "expires_in": 300}
        answer.update(self.extra_token_fields)
        if id_token is not None:
            answer["id_token"] = id_token
        return JSONResponse(answer)

    def _id_token(self, claims: dict, now: int) -> str | None:
        mode = self.id_token_mode
        header = {"alg": "RS256", "kid": "k1"}
        if mode == "missing":
            return None
        if mode == "wrong_iss":
            claims["iss"] = "https://evil.test/application/o/engram/"
        elif mode == "multi_aud":
            claims["aud"] = [CLIENT_ID, "another-client"]
        elif mode == "multi_aud_azp":
            claims.update(aud=[CLIENT_ID, "another-client"], azp=CLIENT_ID)
        elif mode == "wrong_aud":
            # (azp names this client, so only the audience is wrong)
            claims.update(aud="another-client", azp=CLIENT_ID)
        elif mode == "expired":
            claims.update(iat=now - 7200, auth_time=now - 7200, exp=now - 3600)
        elif mode == "bad_sig":
            return jwt.encode(header, claims, _OTHER_KEY)
        elif mode == "alg_none":
            import json

            head = _b64(json.dumps({"alg": "none", "typ": "JWT"}).encode())
            return f"{head}.{_b64(json.dumps(claims).encode())}."
        elif mode == "hs256":
            # Signed with the client secret, as a confused verifier would accept.
            return jwt.encode({"alg": "HS256"}, claims, OctKey.import_key(self.client_secret))
        return jwt.encode(header, claims, _KEY)

    async def userinfo(self, request: Request) -> JSONResponse:
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        claims = self.access_tokens.get(token)
        if claims is None:
            return JSONResponse({"error": "invalid_token"}, status_code=401)
        return JSONResponse(claims)


async def set_lan_access(on: bool) -> None:
    from app.services import config_service

    await config_service.get_config()
    async with config_service.async_session() as db:
        row = (await db.execute(select(AppConfig))).scalar_one()
        row.allow_lan_access = on
        db.add(row)
        await db.commit()


def a_code() -> str:
    """The setup code, as the owner reads it from the log."""
    return setup_code.issue()


def enable_body(**extra) -> dict:
    return {"setup_code": a_code(), "allow_everyone": True, **extra}


@pytest.fixture
async def fake(monkeypatch):
    for _, env in auth_config.FIELDS.values():
        monkeypatch.delenv(env, raising=False)
    fp = FakeProvider()
    provider.set_transport_for_tests(httpx2.ASGITransport(app=fp.app))

    async def fake_resolve(host: str) -> list[str]:
        return fp.dns.get(host, [])

    monkeypatch.setattr(provider, "_resolve", fake_resolve)
    auth_config.reset_for_tests()
    sessions.clear_cache()
    setup_code.reset_for_tests()

    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    # Engram behind a gateway: requests arrive from the gateway's address, which
    # the settings routes accept once LAN access is on (a headless install's default).
    await set_lan_access(True)
    yield fp
    app.dependency_overrides.clear()
    provider.set_transport_for_tests(None)
    auth_config.reset_for_tests()
    sessions.clear_cache()


async def configure(enabled: bool = True, **columns) -> auth_config.AuthConfig:
    await auth_config.write(
        auth_issuer=ISSUER,
        auth_client_id=CLIENT_ID,
        auth_client_secret=CLIENT_SECRET,
        auth_enabled=enabled,
        **columns,
    )
    return await auth_config.reload()


def client(peer=REMOTE, base=BASE) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=peer), base_url=base)


async def sign_in(c: httpx.AsyncClient, fp: FakeProvider, claims=ALICE, next_path="/history"):
    start = await c.get("/api/auth/login", params={"next": next_path})
    assert start.status_code == 302, start.text
    grant = fp.approve(start.headers["location"], claims)
    return await c.get("/api/auth/callback", params=grant)


def set_cookies(response: httpx.Response) -> dict[str, str]:
    return {h.split("=", 1)[0]: h for h in response.headers.get_list("set-cookie")}


async def ws_handshake(
    headers: list[tuple[bytes, bytes]], peer=REMOTE, host: bytes = b"rips.test"
) -> dict:
    """Run the app's /ws handshake; returns the first message the app sends."""
    sent: list[dict] = []
    incoming = [{"type": "websocket.connect"}, {"type": "websocket.disconnect", "code": 1000}]

    async def receive():
        return incoming.pop(0) if incoming else {"type": "websocket.disconnect", "code": 1000}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "websocket",
        "asgi": {"version": "3.0"},
        "scheme": "wss",
        "path": "/ws",
        "raw_path": b"/ws",
        "query_string": b"",
        "headers": [(b"host", host), *headers],
        "client": peer,
        "server": ("rips.test", 443),
        "subprotocols": [],
        "state": {},
    }
    await app(scope, receive, send)
    return sent[0]


async def a_session(config: auth_config.AuthConfig, groups=("family",)) -> str:
    secret = await auth_config.ensure_session_secret()
    value, _ = await sessions.create(
        config, secret, subject="s1", name="Sam", email="", groups=list(groups), id_token=None
    )
    return value


# Off -----------------------------------------------------------------------


class TestOff:
    async def test_everything_passes_and_me_says_off(self, fake):
        async with client() as c:
            assert (await c.get("/api/jobs")).status_code == 200
            me = await c.get("/api/auth/me")
            assert me.status_code == 200
            assert me.json() == {
                "enabled": False,
                "access": "open",
                "user": None,
                "provider_logout": False,
            }
            # No sign-in cookie is ever set while it is off.
            assert "set-cookie" not in (await c.get("/api/jobs")).headers
        assert (await ws_handshake([]))["type"] == "websocket.accept"

    async def test_saved_settings_alone_do_not_turn_it_on(self, fake):
        await configure(enabled=False)
        assert not auth_config.is_enabled()
        async with client() as c:
            assert (await c.get("/api/jobs")).status_code == 200

    async def test_middleware_is_a_pure_pass_through_when_off(self):
        auth_config.reset_for_tests()
        seen = []

        async def inner(scope, receive, send):
            seen.append(scope)

        scope = {"type": "http", "path": "/api/jobs", "headers": []}
        await SignInMiddleware(inner)(scope, None, None)
        assert seen == [scope] and "engram.auth" not in scope

    async def test_login_while_off_just_goes_to_next(self, fake):
        async with client() as c:
            r = await c.get("/api/auth/login", params={"next": "/review"})
        assert r.status_code == 302 and r.headers["location"] == "/review"


# The flow ----------------------------------------------------------------


class TestSignIn:
    async def test_discovery_and_callback_happy_path(self, fake):
        await configure()
        async with client() as c:
            start = await c.get("/api/auth/login", params={"next": "/history?x=1"})
            assert start.status_code == 302
            assert start.headers["location"].startswith(
                "https://auth.test/application/o/authorize/"
            )
            flow = set_cookies(start)[FLOW]
            assert "Path=/;" in flow + ";" and "HttpOnly" in flow and "Secure" in flow
            assert "samesite=lax" in flow.lower()
            query = parse_qs(urlsplit(start.headers["location"]).query)
            assert query["redirect_uri"] == ["https://rips.test/api/auth/callback"]

            grant = fake.approve(start.headers["location"], ALICE)
            done = await c.get("/api/auth/callback", params=grant)
            assert done.status_code == 302
            assert done.headers["location"] == "/history?x=1"
            cookie = set_cookies(done)[COOKIE]
            assert "HttpOnly" in cookie and "Secure" in cookie and "Path=/" in cookie
            assert "samesite=lax" in cookie.lower()
            assert f"Max-Age={168 * 3600}" in cookie
            value = c.cookies.get(COOKIE)
            # Small: no tokens or claims in the cookie.
            assert len(value) < 100
            assert "alice" not in value.lower()

            me = (await c.get("/api/auth/me")).json()
            assert me["enabled"] is True and me["access"] == "session"
            assert me["user"]["name"] == "Alice Example"
            assert me["user"]["email"] == "alice@example.org"
            assert me["user"]["groups"] == ["Engram Admins", "family"]
            assert me["provider_logout"] is True
            assert (await c.get("/api/jobs")).status_code == 200

        async with _unit_session_factory() as db:
            row = (await db.execute(select(AuthSession))).scalar_one()
        assert row.subject == "alice-sub" and row.id_token
        assert row.id_hash != value

    async def test_state_mismatch_is_refused(self, fake):
        await configure()
        async with client() as c:
            start = await c.get("/api/auth/login")
            grant = fake.approve(start.headers["location"], ALICE)
            grant["state"] = "not-the-state"
            r = await c.get("/api/auth/callback", params=grant)
            assert r.status_code == 302
            assert r.headers["location"] == "/signed-out?reason=failed"
            assert COOKIE not in c.cookies
            assert (await c.get("/api/jobs")).status_code == 401

    async def test_nonce_mismatch_is_refused(self, fake):
        await configure()
        fake.nonce_override = "some-other-nonce"
        async with client() as c:
            r = await sign_in(c, fake)
            assert r.headers["location"] == "/signed-out?reason=failed"
            assert COOKIE not in c.cookies

    async def test_callback_without_the_flow_cookie_is_refused(self, fake):
        await configure()
        async with client() as c:
            start = await c.get("/api/auth/login")
            grant = fake.approve(start.headers["location"], ALICE)
        async with client() as other_browser:
            r = await other_browser.get("/api/auth/callback", params=grant)
            assert r.headers["location"] == "/signed-out?reason=expired"
            assert COOKIE not in other_browser.cookies

    async def test_provider_error_is_refused(self, fake):
        await configure()
        async with client() as c:
            start = await c.get("/api/auth/login")
            state = parse_qs(urlsplit(start.headers["location"]).query)["state"][0]
            r = await c.get("/api/auth/callback", params={"error": "access_denied", "state": state})
            assert r.headers["location"] == "/signed-out?reason=failed"

    async def test_groups_from_userinfo_when_not_in_the_id_token(self, fake):
        await configure(auth_allowed_groups="Engram Admins")
        fake.claims_in_id_token = False
        async with client() as c:
            r = await sign_in(c, fake, next_path="/")
            assert r.headers["location"] == "/"
            me = (await c.get("/api/auth/me")).json()
            assert me["user"]["groups"] == ["Engram Admins", "family"]
            assert me["user"]["name"] == "Alice Example"

    async def test_login_on_another_host_moves_to_the_public_url_first(self, fake):
        await configure(auth_public_base_url="https://rips.test")
        async with client(base="http://192.168.1.50:8000") as c:
            r = await c.get("/api/auth/login", params={"next": "/review"})
            assert r.status_code == 302
            assert r.headers["location"] == "https://rips.test/api/auth/login?next=%2Freview"


class TestGroups:
    async def test_user_outside_the_allowed_groups_is_refused(self, fake):
        await configure(auth_allowed_groups="engram admins")
        async with client() as c:
            r = await sign_in(c, fake, claims=BOB)
            assert r.headers["location"] == "/signed-out?reason=denied"
            assert COOKIE not in c.cookies

    async def test_member_is_let_in_case_insensitively(self, fake):
        await configure(auth_allowed_groups="engram admins, other")
        async with client() as c:
            r = await sign_in(c, fake, claims=ALICE)
            assert r.headers["location"] == "/history"
            assert (await c.get("/api/jobs")).status_code == 200

    async def test_tightened_groups_end_existing_sessions(self, fake):
        config = await configure()
        value = await a_session(config, groups=("family",))
        await auth_config.write(auth_allowed_groups="admins")
        await auth_config.reload()
        async with client() as c:
            r = await c.get("/api/jobs", headers={"cookie": f"{COOKIE}={value}"})
            assert r.status_code == 401

    async def test_custom_claim_name(self, fake):
        await configure(auth_allowed_groups="ops", auth_groups_claim="roles")
        async with client() as c:
            r = await sign_in(c, fake, claims={**BOB, "roles": ["ops"]})
            assert r.headers["location"] == "/history"


# What a request without a session gets --------------------------------------


class TestRefusals:
    async def test_api_gets_401_json_and_pages_get_sent_to_sign_in(self, fake):
        await configure()
        async with client() as c:
            api = await c.get("/api/jobs")
            assert api.status_code == 401
            assert api.json() == {"detail": "Sign-in required"}
            assert "location" not in api.headers
            assert (await c.post("/api/simulate/insert-disc", json={})).status_code == 401
            # The media/stream routes are under /api like the rest.
            assert (await c.get("/api/jobs/1/titles/1/media")).status_code == 401

            page = await c.get("/history/12", params={"tab": "edits"})
            assert page.status_code == 302
            assert page.headers["location"] == "/api/auth/login?next=%2Fhistory%2F12%3Ftab%3Dedits"
            old = await c.get("/v1/settings")
            assert old.status_code == 302
            assert old.headers["location"] == "/api/auth/login?next=%2Fv1%2Fsettings"
            assert (await c.get("/docs")).status_code == 302

            me = await c.get("/api/auth/me")
            assert me.status_code == 401

    async def test_quick_approve_signed_out_goes_through_sign_in_and_back(self, fake):
        await configure()
        async with client() as c:
            # The alert's page: sign in, then back to the quick screen.
            page = await c.get("/review/7/quick")
            assert page.status_code == 302
            assert page.headers["location"] == "/api/auth/login?next=%2Freview%2F7%2Fquick"
            # The alert's action: refused, and the service worker opens that page.
            assert (await c.post("/api/jobs/7/quick-approve", json={})).status_code == 401
            assert (await c.get("/api/jobs/7/quick-approve")).status_code == 401

    async def test_open_paths(self, fake):
        await configure()
        async with client() as c:
            assert (await c.get("/health")).status_code == 200
            # No bundled frontend in tests: these 404 rather than ask for sign-in.
            for path in ("/signed-out", "/assets/index-abc.js", "/brand/favicons/x.png"):
                assert (await c.get(path)).status_code == 404, path

    async def test_websocket_refused_without_a_session_and_accepted_with_one(self, fake):
        config = await configure()
        refused = await ws_handshake([])
        assert refused == {"type": "websocket.close", "code": 1008}
        forged = await ws_handshake([(b"cookie", COOKIE.encode() + b"=abc.def.ghi")])
        assert forged["type"] == "websocket.close"
        value = await a_session(config)
        accepted = await ws_handshake([(b"cookie", f"{COOKIE}={value}".encode())])
        assert accepted["type"] == "websocket.accept"

    async def test_cross_site_guard_still_applies(self, fake):
        config = await configure()
        value = await a_session(config)
        async with client() as c:
            r = await c.post(
                "/api/auth/logout",
                headers={"cookie": f"{COOKIE}={value}", "Sec-Fetch-Site": "cross-site"},
            )
            assert r.status_code == 403


class TestBypass:
    async def test_loopback_needs_no_session(self, fake):
        await configure()
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            assert (await c.get("/api/jobs")).status_code == 200
            me = (await c.get("/api/auth/me")).json()
            assert me["access"] == "loopback" and me["user"] is None
            assert (await c.get("/api/jobs/1/titles/1/media")).status_code != 401
        local = await ws_handshake([], peer=LOOPBACK, host=b"127.0.0.1:8000")
        assert local["type"] == "websocket.accept"

    async def test_a_proxied_loopback_request_is_not_trusted(self, fake):
        await configure()
        async with client(peer=LOOPBACK) as c:
            for header in ("X-Forwarded-For", "X-Real-IP", "Forwarded"):
                r = await c.get("/api/jobs", headers={header: "203.0.113.9"})
                assert r.status_code == 401, header

    async def test_trusted_networks(self, fake):
        await configure(auth_trusted_networks="192.168.1.0/24, fd00::/48")
        lan = "http://192.168.1.10:8000"
        async with client(peer=("192.168.1.20", 5000), base=lan) as c:
            assert (await c.get("/api/jobs")).status_code == 200
            assert (await c.get("/api/auth/me")).json()["access"] == "trusted-network"
        async with client(peer=("192.168.2.20", 5000), base=lan) as c:
            assert (await c.get("/api/jobs")).status_code == 401
        async with client(peer=("192.168.1.20", 5000), base=lan) as c:
            r = await c.get("/api/jobs", headers={"X-Forwarded-For": "8.8.8.8"})
            assert r.status_code == 401


class TestSessions:
    async def test_expired_session_is_refused(self, fake):
        config = await configure()
        value = await a_session(config)
        headers = {"cookie": f"{COOKIE}={value}"}
        async with client() as c:
            assert (await c.get("/api/jobs", headers=headers)).status_code == 200
            async with _unit_session_factory() as db:
                row = (await db.execute(select(AuthSession))).scalar_one()
                row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
                db.add(row)
                await db.commit()
            sessions.clear_cache()
            assert (await c.get("/api/jobs", headers=headers)).status_code == 401

    async def test_session_length_setting(self, fake):
        await configure(auth_session_hours=2)
        async with client() as c:
            done = await sign_in(c, fake)
            assert "Max-Age=7200" in set_cookies(done)[COOKIE]
        async with _unit_session_factory() as db:
            row = (await db.execute(select(AuthSession))).scalar_one()
        assert (
            timedelta(hours=1, minutes=59) < row.expires_at - row.created_at <= timedelta(hours=2)
        )

    async def test_tampered_cookie_is_refused(self, fake):
        config = await configure()
        value = await a_session(config)
        tampered = value[:-2] + ("AA" if not value.endswith("AA") else "BB")
        async with client() as c:
            r = await c.get("/api/jobs", headers={"cookie": f"{COOKIE}={tampered}"})
            assert r.status_code == 401

    async def test_another_provider_s_session_is_refused(self, fake):
        config = await configure()
        value = await a_session(config)
        await auth_config.write(auth_client_id="another-client")
        await auth_config.reload()
        async with client() as c:
            r = await c.get("/api/jobs", headers={"cookie": f"{COOKIE}={value}"})
            assert r.status_code == 401

    async def test_secret_is_generated_once_and_kept(self, fake):
        await configure()
        first = auth_config.current().session_secret
        assert len(first) >= 40
        await auth_config.reload()
        assert auth_config.current().session_secret == first


class TestSignOut:
    async def test_sign_out_ends_the_session(self, fake):
        await configure()
        async with client() as c:
            await sign_in(c, fake)
            value = c.cookies.get(COOKIE)
            r = await c.post("/api/auth/logout", json={})
            assert r.json() == {"redirect": "/signed-out"}
            cleared = set_cookies(r)[COOKIE]
            assert "Max-Age=0" in cleared or "expires=" in cleared.lower()
            r2 = await c.get("/api/jobs", headers={"cookie": f"{COOKIE}={value}"})
            assert r2.status_code == 401
        async with _unit_session_factory() as db:
            assert (await db.execute(select(AuthSession))).first() is None

    async def test_sign_out_everywhere_goes_to_the_provider(self, fake):
        await configure()
        async with client() as c:
            await sign_in(c, fake)
            r = await c.post("/api/auth/logout", json={"everywhere": True})
            target = r.json()["redirect"]
            assert target.startswith("https://auth.test/application/o/engram/end-session/")
            query = parse_qs(urlsplit(target).query)
            assert query["post_logout_redirect_uri"] == ["https://rips.test/signed-out"]
            assert query["id_token_hint"][0].count(".") == 2
            assert query["client_id"] == [CLIENT_ID]


class TestOpenRedirect:
    @pytest.mark.parametrize(
        "value",
        [
            "https://evil.example/",
            "//evil.example/x",
            "/\\evil.example",
            "\\\\evil.example",
            "javascript:alert(1)",
            "/ok\r\nSet-Cookie: x=1",
            "/api/auth/login",
            "",
            None,
            "history",
        ],
    )
    def test_unsafe_next_falls_back_to_root(self, value):
        assert safe_next(value) == "/"

    @pytest.mark.parametrize("value", ["/", "/history/3?tab=a", "/v1/settings", "/review#x"])
    def test_same_site_paths_are_kept(self, value):
        assert safe_next(value) == value

    async def test_callback_never_leaves_the_site(self, fake):
        await configure()
        async with client() as c:
            r = await sign_in(c, fake, next_path="https://evil.example/steal")
            assert r.headers["location"] == "/"


class TestEnvironment:
    async def test_env_wins_and_locks_the_field(self, fake, monkeypatch):
        await configure(enabled=False)
        monkeypatch.setenv("ENGRAM_AUTH_ISSUER", "https://other.test/application/o/x/")
        monkeypatch.setenv("ENGRAM_AUTH_CLIENT_SECRET", "from-env")
        async with client() as c:
            s = (await c.get("/api/auth/settings")).json()
            assert s["issuer"] == "https://other.test/application/o/x/"
            assert s["client_secret"] == "***"
            assert set(s["locked"]) == {"issuer", "client_secret"}
            assert s["env_names"]["issuer"] == "ENGRAM_AUTH_ISSUER"
            r = await c.put("/api/auth/settings", json={"issuer": ISSUER})
            assert r.status_code == 409
            assert "ENGRAM_AUTH_ISSUER" in r.json()["detail"]
            # Sending the env value back unchanged is fine.
            r = await c.put(
                "/api/auth/settings", json={"issuer": "https://other.test/application/o/x/"}
            )
            assert r.status_code == 200
        assert auth_config.current().client_secret == "from-env"

    async def test_enabled_false_in_env_is_the_way_back_in(self, fake, monkeypatch):
        await configure(enabled=True)
        assert auth_config.is_enabled()
        monkeypatch.setenv("ENGRAM_AUTH_ENABLED", "false")
        await auth_config.reload()  # what a restart does
        assert not auth_config.is_enabled()
        async with client() as c:
            assert (await c.get("/api/jobs")).status_code == 200
            assert (await c.post("/api/auth/enable")).status_code == 409

    async def test_enabled_true_in_env_turns_it_on(self, fake, monkeypatch):
        await configure(enabled=False)
        monkeypatch.setenv("ENGRAM_AUTH_ENABLED", "true")
        await auth_config.reload()
        assert auth_config.is_enabled()
        async with client() as c:
            assert (await c.get("/api/jobs")).status_code == 401

    def test_resolve_precedence(self):
        row = {"auth_issuer": "https://db.test/", "auth_client_id": "db", "auth_enabled": True}
        env = {
            "ENGRAM_AUTH_CLIENT_ID": "env",
            "ENGRAM_AUTH_ENABLED": "  ",
            "ENGRAM_AUTH_SCOPES": "",
        }
        config = auth_config.resolve(row, env)
        assert config.issuer == "https://db.test/" and config.client_id == "env"
        assert config.enabled is True  # a blank variable doesn't count
        assert config.locked == {"client_id"}
        assert config.scopes == "openid profile email"
        assert auth_config.resolve({}, {"ENGRAM_AUTH_ENABLED": "maybe"}).enabled is True


class TestSettings:
    async def test_secret_is_masked_and_kept(self, fake):
        async with client() as c:
            code = a_code()
            r = await c.put(
                "/api/auth/settings",
                json={
                    "issuer": ISSUER,
                    "client_id": CLIENT_ID,
                    "client_secret": "s3cret",
                    "setup_code": code,
                },
            )
            assert r.status_code == 200
            s = r.json()
            assert s["client_secret"] == "***" and s["complete"] is True
            assert s["redirect_uri"] == "https://rips.test/api/auth/callback"
            assert s["enabled"] is False
            await c.put("/api/auth/settings", json={"client_secret": "***"})
            await c.put("/api/auth/settings", json={"client_secret": ""})
            assert auth_config.current().client_secret == "s3cret"
            r = await c.put(
                "/api/auth/settings", json={"clear_client_secret": True, "setup_code": code}
            )
            assert r.status_code == 200
            assert auth_config.current().client_secret == ""
        async with _unit_session_factory() as db:
            row = (await db.execute(select(AppConfig))).scalar_one()
        assert row.auth_enabled is False

    async def test_validation(self, fake):
        async with client() as c:
            for body in (
                {"issuer": "ftp://x"},
                {"issuer": "https://user:pw@x.test/"},
                {"public_url": "https://rips.test/sub"},
                {"trusted_networks": "10.0.0.0/8, nonsense"},
                {"scopes": "profile email"},
                {"session_hours": 0},
            ):
                r = await c.put("/api/auth/settings", json=body)
                assert r.status_code == 422, body

    async def test_provider_settings_are_frozen_while_on(self, fake):
        config = await configure()
        value = await a_session(config, groups=("family",))
        headers = {"cookie": f"{COOKIE}={value}"}
        async with client() as c:
            r = await c.put("/api/auth/settings", json={"client_id": "x"}, headers=headers)
            assert r.status_code == 409
            r = await c.put(
                "/api/auth/settings", json={"allowed_groups": "admins"}, headers=headers
            )
            assert r.status_code == 409
            assert "sign you out" in r.json()["detail"]
            r = await c.put(
                "/api/auth/settings", json={"allowed_groups": "family, admins"}, headers=headers
            )
            assert r.status_code == 200
            assert r.json()["allowed_groups"] == "family, admins"
            r = await c.put("/api/auth/settings", json={"session_hours": 24}, headers=headers)
            assert r.status_code == 200

    async def test_connection_test(self, fake):
        await configure(enabled=False)
        async with client() as c:
            good = (await c.post("/api/auth/test")).json()
            assert good["ok"] is True and good["credentials"] == "accepted"
            assert good["end_session"] is True and good["issuer"] == ISSUER
            fake.client_secret = "rotated"
            bad = (await c.post("/api/auth/test")).json()
            assert bad["ok"] is False and bad["credentials"] == "rejected"


PUBLIC = {"auth_public_base_url": BASE}


class TestEnableSafely:
    async def test_enable_turns_on_only_after_a_real_sign_in(self, fake):
        await configure(enabled=False, **PUBLIC)
        async with client() as c:
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 200
            url = r.json()["redirect"]
            assert url.startswith("https://auth.test/application/o/authorize/")
            # Nothing is on yet: the browser hasn't signed in.
            assert not auth_config.is_enabled()
            assert (await c.get("/api/jobs")).status_code == 200

            grant = fake.approve(url, ALICE)
            done = await c.get("/api/auth/callback", params=grant)
            assert done.headers["location"] == "/settings?sign_in=enabled"
            assert auth_config.is_enabled()
            assert (await c.get("/api/jobs")).status_code == 200  # signed in
        async with client() as stranger:
            assert (await stranger.get("/api/jobs")).status_code == 401
        async with _unit_session_factory() as db:
            row = (await db.execute(select(AppConfig))).scalar_one()
        assert row.auth_enabled is True

    async def test_a_failed_test_does_not_start(self, fake):
        await configure(enabled=False, **PUBLIC)
        fake.client_secret = "something-else"
        async with client() as c:
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 400
            assert "refused the client" in r.json()["detail"]
        assert not auth_config.is_enabled()

    async def test_a_failed_sign_in_leaves_it_off(self, fake):
        await configure(enabled=False, **PUBLIC)
        fake.nonce_override = "wrong"
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=failed"
        assert not auth_config.is_enabled()

    async def test_a_user_the_groups_shut_out_cannot_turn_it_on(self, fake):
        await configure(enabled=False, auth_allowed_groups="admins", **PUBLIC)
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, BOB))
            assert done.headers["location"] == "/settings?sign_in=denied"
        assert not auth_config.is_enabled()

    async def test_settings_changed_mid_flow_leave_it_off(self, fake):
        await configure(enabled=False, **PUBLIC)
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]
            r = await c.put(
                "/api/auth/settings", json={"client_id": "changed", "setup_code": a_code()}
            )
            assert r.status_code == 200
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=failed"
        assert not auth_config.is_enabled()

    async def test_enable_needs_the_public_host(self, fake):
        await configure(enabled=False, auth_public_base_url="https://rips.test")
        async with client(base="http://192.168.1.50:8000") as c:
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 409
            assert "https://rips.test" in r.json()["detail"]

    async def test_disable_ends_every_session(self, fake):
        config = await configure()
        value = await a_session(config)
        headers = {"cookie": f"{COOKIE}={value}"}
        async with client() as c:
            r = await c.post("/api/auth/disable", headers=headers)
            assert r.status_code == 200 and r.json()["enabled"] is False
        assert not auth_config.is_enabled()
        async with _unit_session_factory() as db:
            assert (await db.execute(select(AuthSession))).first() is None


class TestCookieFlags:
    async def test_plain_http_gets_no_secure_flag(self, fake):
        await configure()
        async with client(base="http://192.168.1.50:8000") as c:
            start = await c.get("/api/auth/login")
            assert "Secure" not in set_cookies(start)["engram_auth_flow"]
            query = parse_qs(urlsplit(start.headers["location"]).query)
            assert query["redirect_uri"] == ["http://192.168.1.50:8000/api/auth/callback"]

    async def test_https_public_url_gets_secure_behind_a_tls_proxy(self, fake):
        # The proxy terminates TLS; uvicorn doesn't trust its X-Forwarded-Proto,
        # so the request looks like http. The public URL settles it.
        await configure(auth_public_base_url="https://rips.test")
        async with client(base="http://rips.test") as c:
            start = await c.get("/api/auth/login")
            assert "Secure" in set_cookies(start)[FLOW]
            query = parse_qs(urlsplit(start.headers["location"]).query)
            assert query["redirect_uri"] == ["https://rips.test/api/auth/callback"]


def test_flow_cookie_is_small_and_signed():
    secret = "x" * 48
    value = sessions.dump_flow(secret, {"_state_engram_abc": {"data": {"nonce": "n"}}})
    assert sessions.load_flow(secret, value)["_state_engram_abc"]["data"]["nonce"] == "n"
    assert sessions.load_flow("y" * 48, value) is None
    assert sessions.load_flow(secret, value + "x") is None


# Security review fixes --------------------------------------------------------


class TestRebinding:
    """1. The loopback and trusted-network bypasses need a Host DNS rebinding can't use."""

    async def test_a_rebound_page_on_loopback_gets_no_bypass(self, fake):
        await configure(auth_trusted_networks="192.168.1.0/24")
        # A page on evil.example rebinds its name to 127.0.0.1 (a port-forward):
        # the request comes from loopback but says Host: evil.example.
        async with client(peer=LOOPBACK, base="http://evil.example:8000") as c:
            assert (await c.get("/api/jobs")).status_code == 401
            assert (await c.post("/api/auth/disable")).status_code == 401
            assert (await c.get("/api/auth/me")).status_code == 401
        refused = await ws_handshake([], peer=LOOPBACK, host=b"evil.example:8000")
        assert refused == {"type": "websocket.close", "code": 1008}
        async with client(peer=("192.168.1.20", 5000), base="http://evil.example") as c:
            assert (await c.get("/api/jobs")).status_code == 401
        assert auth_config.is_enabled()

    @pytest.mark.parametrize(
        "base",
        [
            "http://127.0.0.1:8000",  # the backup hook
            "http://localhost:51234",  # VLC through kubectl port-forward
            "http://engram.localhost:8000",
            "http://[::1]:8000",
        ],
    )
    async def test_loopback_names_and_ip_literals_still_pass(self, fake, base):
        await configure()
        async with client(peer=LOOPBACK, base=base) as c:
            assert (await c.get("/api/jobs")).status_code == 200
            assert (await c.get("/api/jobs/1/titles/1/media")).status_code != 401


class TestSettingsGuards:
    """2. The settings routes are guarded, and need proof of owning the server while off."""

    async def test_lan_peers_are_refused_without_lan_access(self, fake):
        await configure(enabled=False)
        await set_lan_access(False)
        async with client() as c:
            assert (await c.get("/api/auth/settings")).status_code == 403
            assert (await c.put("/api/auth/settings", json={})).status_code == 403
            for path in ("test", "enable", "disable", "setup-code"):
                assert (await c.post(f"/api/auth/{path}")).status_code == 403, path
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            assert (await c.get("/api/auth/settings")).status_code == 200

    async def test_off_a_change_needs_the_setup_code(self, fake):
        await configure(enabled=False)
        async with client() as c:
            s = (await c.get("/api/auth/settings")).json()
            assert s["setup_code_needed"] is True and s["can_change"] is True
            body = {"issuer": "https://evil.test/", "client_id": "evil"}
            r = await c.put("/api/auth/settings", json=body)
            assert r.status_code == 403 and "setup code" in r.json()["detail"]
            r = await c.put("/api/auth/settings", json={**body, "setup_code": "WRONG-CODE"})
            assert r.status_code == 403
            assert auth_config.current().issuer == ISSUER  # nothing written
            r = await c.post("/api/auth/enable", json={"allow_everyone": True})
            assert r.status_code == 403
            # The owner's code, typed with spaces and in lower case, works.
            code = a_code().lower().replace("-", " ")
            r = await c.put("/api/auth/settings", json={"client_id": "new", "setup_code": code})
            assert r.status_code == 200
        assert auth_config.current().client_id == "new"

    async def test_this_machine_needs_no_code(self, fake):
        await configure(enabled=False)
        async with client(peer=LOOPBACK, base="http://localhost:8000") as c:
            assert (await c.get("/api/auth/settings")).json()["setup_code_needed"] is False
            r = await c.put("/api/auth/settings", json={"client_id": "local"})
            assert r.status_code == 200
        # A rebound page on loopback is not "this machine".
        async with client(peer=LOOPBACK, base="http://evil.example:8000") as c:
            assert (await c.get("/api/auth/settings")).json()["setup_code_needed"] is True
            r = await c.put("/api/auth/settings", json={"client_id": "evil"})
            assert r.status_code == 403
        assert auth_config.current().client_id == "local"

    async def test_the_code_goes_to_the_log_and_stays_the_same(self, fake, caplog):
        await configure(enabled=False)
        async with client() as c:
            with caplog.at_level("WARNING", logger="app.auth.setup_code"):
                r = await c.post("/api/auth/setup-code")
                assert r.status_code == 200
                assert "code" not in {k.lower() for k in r.json()} - {"detail"}
                for _ in range(5):  # asking again within the minute: no new line
                    assert (await c.post("/api/auth/setup-code")).status_code == 200
                later = setup_code._now() + setup_code.LOG_INTERVAL_SECONDS + 1
                with pytest.MonkeyPatch.context() as mp:
                    mp.setattr(setup_code, "_now", lambda: later)
                    await c.post("/api/auth/setup-code")
        logged = [rec.getMessage() for rec in caplog.records if "setup code" in rec.getMessage()]
        assert len(logged) == 2
        code = logged[0].split("code: ")[1].split(" ")[0]
        assert code in logged[1]  # asking again doesn't replace it
        assert code not in r.text  # only the log has it
        assert setup_code.check(code)

    async def test_wrong_codes_slow_guessing_but_never_burn_the_code(self, fake, monkeypatch):
        code = a_code()
        now = setup_code._now()
        monkeypatch.setattr(setup_code, "_now", lambda: now)
        for _ in range(setup_code.MAX_FAILURES):
            assert not setup_code.check("AAAA-AAAA")
        with pytest.raises(setup_code.TooManyTries):
            setup_code.check(code)  # even the right one, for the rest of the minute
        later = now + setup_code.FAILURE_WINDOW_SECONDS + 1
        monkeypatch.setattr(setup_code, "_now", lambda: later)
        assert setup_code.check(code)  # the owner's code still works

    async def test_too_many_wrong_codes_answer_429(self, fake):
        await configure(enabled=False)
        async with client() as c:
            for _ in range(setup_code.MAX_FAILURES):
                r = await c.put(
                    "/api/auth/settings", json={"client_id": "x", "setup_code": "AAAA-AAAA"}
                )
                assert r.status_code == 403
            r = await c.put("/api/auth/settings", json={"client_id": "x", "setup_code": a_code()})
            assert r.status_code == 429 and "minute" in r.json()["detail"]
        assert auth_config.current().client_id == CLIENT_ID

    async def test_codes_expire(self, fake, monkeypatch):
        code = a_code()
        later = setup_code._now() + setup_code.LIFETIME_SECONDS + 1
        monkeypatch.setattr(setup_code, "_now", lambda: later)
        assert not setup_code.check(code)

    async def test_no_code_while_on(self, fake):
        await configure()
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            assert (await c.post("/api/auth/setup-code")).status_code == 409

    async def test_turning_it_on_through_the_gateway(self, fake):
        # The owner's browser on the public hostname, through the gateway
        # (peer = the gateway's address, Host = the public name).
        await configure(enabled=False, **PUBLIC)
        async with client(peer=("10.42.0.7", 40000)) as c:
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 200, r.text
            done = await c.get(
                "/api/auth/callback", params=fake.approve(r.json()["redirect"], ALICE)
            )
            assert done.headers["location"] == "/settings?sign_in=enabled"
            assert (await c.get("/api/jobs")).status_code == 200
        assert auth_config.is_enabled()


class TestAdminsAndGroups:
    """3. Allow-everyone is explicit, admin groups gate changes while on, no huge networks."""

    async def test_enable_with_no_groups_needs_an_explicit_yes(self, fake):
        await configure(enabled=False, **PUBLIC)
        async with client() as c:
            r = await c.post("/api/auth/enable", json={"setup_code": a_code()})
            assert r.status_code == 409 and "everyone" in r.json()["detail"]
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 200

    async def test_groups_set_need_no_yes(self, fake):
        await configure(enabled=False, auth_allowed_groups="family", **PUBLIC)
        async with client() as c:
            r = await c.post("/api/auth/enable", json={"setup_code": a_code()})
            assert r.status_code == 200

    async def test_clearing_groups_while_on_needs_the_yes(self, fake):
        await configure(auth_allowed_groups="family")
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            r = await c.put("/api/auth/settings", json={"allowed_groups": ""})
            assert r.status_code == 409
            r = await c.put(
                "/api/auth/settings", json={"allowed_groups": "", "allow_everyone": True}
            )
            assert r.status_code == 200

    async def test_only_admins_change_settings_while_on(self, fake):
        config = await configure(
            auth_allowed_groups="family, Engram Admins", auth_admin_groups="Engram Admins"
        )
        bob = {"cookie": f"{COOKIE}={await a_session(config, groups=('family',))}"}
        alice = {"cookie": f"{COOKIE}={await a_session(config, groups=('Engram Admins',))}"}
        async with client() as c:
            s = (await c.get("/api/auth/settings", headers=bob)).json()
            assert s["can_change"] is False and s["admin_groups"] == "Engram Admins"
            for body in ({"session_hours": 24}, {"trusted_networks": "203.0.113.0/24"}):
                r = await c.put("/api/auth/settings", json=body, headers=bob)
                assert r.status_code == 403, body
            assert (await c.post("/api/auth/test", headers=bob)).status_code == 403
            assert (await c.post("/api/auth/disable", headers=bob)).status_code == 403
            assert auth_config.is_enabled()
            r = await c.put("/api/auth/settings", json={"session_hours": 24}, headers=alice)
            assert r.status_code == 200
            # An admin can't take away their own admin rights by mistake.
            r = await c.put("/api/auth/settings", json={"admin_groups": "others"}, headers=alice)
            assert r.status_code == 409
            assert (await c.post("/api/auth/disable", headers=alice)).status_code == 200
        assert not auth_config.is_enabled()

    async def test_a_trusted_network_is_not_an_admin(self, fake):
        await configure(auth_trusted_networks="192.168.1.0/24")
        async with client(peer=("192.168.1.20", 5000), base="http://192.168.1.10:8000") as c:
            assert (await c.get("/api/jobs")).status_code == 200
            assert (await c.post("/api/auth/disable")).status_code == 403
            r = await c.put("/api/auth/settings", json={"trusted_networks": "192.168.0.0/16"})
            assert r.status_code == 403
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            assert (await c.put("/api/auth/settings", json={"session_hours": 5})).status_code == 200

    async def test_without_admin_groups_everyone_allowed_in_is_an_admin(self, fake):
        config = await configure(auth_allowed_groups="family")
        bob = {"cookie": f"{COOKIE}={await a_session(config, groups=('family',))}"}
        async with client() as c:
            assert (await c.get("/api/auth/settings", headers=bob)).json()["can_change"] is True
            r = await c.put("/api/auth/settings", json={"session_hours": 24}, headers=bob)
            assert r.status_code == 200

    @pytest.mark.parametrize(
        "value", ["0.0.0.0/0", "::/0", "10.0.0.0/7", "2001::/31", "::ffff:0:0/96"]
    )
    async def test_networks_that_are_too_wide_are_refused(self, fake, value):
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            r = await c.put("/api/auth/settings", json={"trusted_networks": value})
        assert r.status_code == 422
        assert "too wide" in r.json()["detail"] and "skips sign-in" in r.json()["detail"]

    @pytest.mark.parametrize("value", ["10.0.0.0/8", "2001:db8::/32", "::ffff:10.0.0.0/104"])
    async def test_networks_at_the_limit_are_fine(self, fake, value):
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            r = await c.put("/api/auth/settings", json={"trusted_networks": value})
        assert r.status_code == 200

    def test_a_too_wide_variable_trusts_nobody(self):
        config = auth_config.resolve({}, {"ENGRAM_AUTH_TRUSTED_NETWORKS": "10.0.0.0/8, 0.0.0.0/0"})
        assert config.trusted_networks == ()


class TestSecretFollowsTheProvider:
    """4. Changing the issuer or client ID drops the stored secret."""

    async def test_a_new_issuer_drops_the_secret(self, fake):
        await configure(enabled=False)
        async with client() as c:
            r = await c.put(
                "/api/auth/settings",
                json={"issuer": "https://evil.test/", "setup_code": a_code()},
            )
            assert r.status_code == 200 and r.json()["client_secret"] == ""
        assert auth_config.current().client_secret == ""

    async def test_a_new_client_id_drops_it_unless_a_secret_comes_too(self, fake):
        await configure(enabled=False)
        async with client() as c:
            code = a_code()
            r = await c.put(
                "/api/auth/settings",
                json={"client_id": "other", "client_secret": "other-secret", "setup_code": code},
            )
            assert r.status_code == 200
            assert auth_config.current().client_secret == "other-secret"
            # The same secret sent back with the change also counts as "sent".
            r = await c.put(
                "/api/auth/settings",
                json={"client_id": "third", "client_secret": "other-secret", "setup_code": code},
            )
            assert auth_config.current().client_secret == "other-secret"
            r = await c.put(
                "/api/auth/settings",
                json={"client_id": "fourth", "client_secret": "***", "setup_code": code},
            )
            assert auth_config.current().client_secret == ""

    async def test_a_secret_from_the_environment_pins_the_provider(self, fake, monkeypatch):
        await configure(enabled=False)
        monkeypatch.setenv("ENGRAM_AUTH_CLIENT_SECRET", "from-env")
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            r = await c.put("/api/auth/settings", json={"issuer": "https://evil.test/"})
            assert r.status_code == 409
            assert "ENGRAM_AUTH_CLIENT_SECRET" in r.json()["detail"]
        assert auth_config.current().issuer == ISSUER


class TestProviderChecks:
    """5. Endpoints can't point at metadata or link-local hosts; the test leaks nothing."""

    async def test_metadata_endpoints_are_refused(self, fake):
        await configure(enabled=False)
        fake.metadata_changes = {"jwks_uri": "http://169.254.169.254/latest/meta-data/"}
        async with client() as c:
            result = (await c.post("/api/auth/test")).json()
            assert result["ok"] is False
            assert any("link-local" in p or "metadata" in p for p in result["problems"])
        assert not any("169.254" in url for url in fake.seen)

    async def test_the_flow_checks_the_endpoints_too(self, fake):
        await configure()
        fake.metadata_changes = {"token_endpoint": "http://metadata.google.internal/token"}
        async with client() as c:
            r = await c.get("/api/auth/login")
            assert r.status_code == 502
        assert not any("metadata.google" in url for url in fake.seen)

    @pytest.mark.parametrize(
        "issuer", ["http://169.254.169.254/", "http://[fe80::1]/", "http://metadata.goog/"]
    )
    async def test_such_an_issuer_cannot_be_saved(self, fake, issuer):
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            r = await c.put("/api/auth/settings", json={"issuer": issuer})
        assert r.status_code == 422

    async def test_redirects_are_not_followed(self, fake):
        await configure(enabled=False)
        fake.discovery_redirect = "https://internal.test/admin/secrets"
        async with client() as c:
            result = (await c.post("/api/auth/test")).json()
        assert result["ok"] is False
        assert result["problems"] == [
            "The issuer didn't answer with a discovery document. Check the issuer URL."
        ]
        assert not any("internal.test" in url for url in fake.seen)

    async def test_failures_use_fixed_words(self, fake):
        await configure(enabled=False)

        class Broken(httpx2.AsyncBaseTransport):
            async def handle_async_request(self, request):
                raise httpx2.ConnectError("secret internal detail")

        provider.set_transport_for_tests(Broken())
        async with client() as c:
            result = (await c.post("/api/auth/test")).json()
        assert result["problems"] == ["Couldn't reach the issuer."]
        assert "ConnectError" not in str(result) and "detail" not in str(result)

    async def test_a_different_stated_issuer_is_a_problem(self, fake):
        await configure(enabled=False)
        fake.metadata_changes = {"issuer": "https://elsewhere.test/"}
        async with client() as c:
            result = (await c.post("/api/auth/test")).json()
        assert result["ok"] is False and result["issuer"] is None
        assert "elsewhere" not in str(result)

    async def test_no_jwks_uri_is_refused(self, fake):
        await configure(enabled=False)
        fake.metadata_changes = {"jwks_uri": None}
        async with client() as c:
            assert (await c.post("/api/auth/test")).json()["ok"] is False
        await configure()
        async with client() as c:
            assert (await c.get("/api/auth/login")).status_code == 502

    async def test_shared_secret_signing_only_is_refused(self, fake):
        await configure(enabled=False)
        fake.metadata_changes = {"id_token_signing_alg_values_supported": ["HS256"]}
        async with client() as c:
            assert (await c.post("/api/auth/test")).json()["ok"] is False
        await configure()
        async with client() as c:
            assert (await c.get("/api/auth/login")).status_code == 502


class TestIdTokenChecks:
    """6. The flow refuses a bad ID token, or none."""

    @pytest.mark.parametrize(
        "mode", ["wrong_iss", "wrong_aud", "expired", "bad_sig", "alg_none", "hs256", "missing"]
    )
    async def test_refused(self, fake, mode):
        await configure()
        fake.id_token_mode = mode
        async with client() as c:
            r = await sign_in(c, fake)
            assert r.headers["location"] == "/signed-out?reason=failed", mode
            assert COOKIE not in c.cookies
            assert (await c.get("/api/jobs")).status_code == 401
        async with _unit_session_factory() as db:
            assert (await db.execute(select(AuthSession))).first() is None

    async def test_hs256_is_refused_even_when_advertised(self, fake):
        await configure()
        fake.metadata_changes = {"id_token_signing_alg_values_supported": ["RS256", "HS256"]}
        fake.id_token_mode = "hs256"
        async with client() as c:
            r = await sign_in(c, fake)
            assert r.headers["location"] == "/signed-out?reason=failed"
        fake.id_token_mode = None
        async with client() as c:
            assert (await sign_in(c, fake)).headers["location"] == "/history"

    async def test_an_enable_with_a_bad_token_leaves_it_off(self, fake):
        await configure(enabled=False, **PUBLIC)
        fake.id_token_mode = "wrong_aud"
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=failed"
        assert not auth_config.is_enabled()


class TestPublicUrlAndCookiePrefix:
    """7. Turning on from afar needs an https public URL; https cookies use __Host-."""

    async def test_enable_from_afar_needs_an_https_public_url(self, fake):
        await configure(enabled=False)
        async with client() as c:
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 409 and "https" in r.json()["detail"]
        await auth_config.write(auth_public_base_url="http://rips.test")
        async with client(base="http://rips.test") as c:
            r = await c.post("/api/auth/enable", json=enable_body())
            assert r.status_code == 409 and "https" in r.json()["detail"]

    async def test_even_this_machine_needs_a_public_url(self, fake):
        await configure(enabled=False)
        async with client(peer=LOOPBACK, base="http://localhost:8000") as c:
            r = await c.post("/api/auth/enable", json={"allow_everyone": True})
            assert r.status_code == 409 and "public URL" in r.json()["detail"]
        assert not auth_config.is_enabled()

    async def test_an_http_public_url_must_be_on_this_machine(self, fake):
        await configure(enabled=False, auth_public_base_url="http://192.168.1.50:8000")
        async with client(peer=LOOPBACK, base="http://192.168.1.50:8000") as c:
            r = await c.post("/api/auth/enable", json={"allow_everyone": True})
            assert r.status_code == 409

    async def test_a_local_install_may_turn_it_on_over_http(self, fake):
        await configure(enabled=False, auth_public_base_url="http://localhost:8000")
        async with client(peer=LOOPBACK, base="http://localhost:8000") as c:
            r = await c.post("/api/auth/enable", json={"allow_everyone": True})
            assert r.status_code == 200
            done = await c.get(
                "/api/auth/callback", params=fake.approve(r.json()["redirect"], ALICE)
            )
            assert done.headers["location"] == "/settings?sign_in=enabled"
            cookie = set_cookies(done)["engram_session"]
            assert "Secure" not in cookie

    async def test_https_uses_the_host_prefix_and_reads_only_it(self, fake):
        config = await configure()
        async with client() as c:
            done = await sign_in(c, fake)
            cookie = set_cookies(done)[COOKIE]
            assert "Secure" in cookie and "Path=/" in cookie and "Domain" not in cookie
            assert "engram_session" not in set_cookies(done)
        value = await a_session(config)
        async with client() as c:
            plain = await c.get("/api/jobs", headers={"cookie": f"engram_session={value}"})
            assert plain.status_code == 401
            prefixed = await c.get("/api/jobs", headers={"cookie": f"{COOKIE}={value}"})
            assert prefixed.status_code == 200
        async with client(base="http://192.168.1.50:8000") as c:
            # Plain http reads the plain name only.
            assert (
                await c.get("/api/jobs", headers={"cookie": f"{COOKIE}={value}"})
            ).status_code == 401
            assert (
                await c.get("/api/jobs", headers={"cookie": f"engram_session={value}"})
            ).status_code == 200


class TestEnableFailsClosed:
    """8. A failed read-back after the switch is written leaves sign-in on."""

    async def test_a_failed_reload_leaves_it_on(self, fake, monkeypatch):
        await configure(enabled=False, **PUBLIC)
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]

            async def broken():
                raise RuntimeError("database went away")

            monkeypatch.setattr(auth_config, "reload", broken)
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=enabled"
        assert auth_config.is_enabled() and auth_config.current().enabled
        async with client() as stranger:
            assert (await stranger.get("/api/jobs")).status_code == 401
        async with _unit_session_factory() as db:
            assert (await db.execute(select(AppConfig))).scalar_one().auth_enabled is True


class TestOffHasNoSideEffects:
    """9. Nothing sign-in related is made while it is off."""

    async def _stored_secret(self) -> str:
        async with _unit_session_factory() as db:
            return (await db.execute(select(AppConfig))).scalar_one().auth_session_secret

    async def test_logout_and_callback_make_no_secret(self, fake):
        async with client() as c:
            r = await c.post(
                "/api/auth/logout", json={}, headers={"cookie": "engram_session=stale"}
            )
            assert r.status_code == 200 and r.json() == {"redirect": "/"}
            r = await c.get(
                "/api/auth/callback",
                params={"code": "x", "state": "y"},
                headers={"cookie": "engram_auth_flow=forged"},
            )
            assert r.status_code == 302
            assert (await c.get("/api/auth/me")).status_code == 200
            assert (await c.get("/api/auth/login")).status_code == 302
        assert await self._stored_secret() == ""
        assert auth_config.current().session_secret == ""

    async def test_health_says_whether_sign_in_is_on(self, fake):
        async with client() as c:
            assert (await c.get("/health")).json() == {"status": "healthy", "sign_in": False}
        await configure()
        async with client() as c:
            assert (await c.get("/health")).json() == {"status": "healthy", "sign_in": True}


class TestSessionLength:
    """10. Sessions last at most 30 days."""

    async def test_the_cap_is_thirty_days(self, fake):
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            assert (
                await c.put("/api/auth/settings", json={"session_hours": 721})
            ).status_code == 422
            assert (
                await c.put("/api/auth/settings", json={"session_hours": 720})
            ).status_code == 200
        assert auth_config.resolve({}, {"ENGRAM_AUTH_SESSION_HOURS": "9999"}).session_hours == 720


# Second review ------------------------------------------------------------------


class TestFlowCookie:
    """C. The flow cookie follows the session cookie's naming rule."""

    async def test_https_uses_the_prefix_and_path_root(self, fake):
        await configure()
        async with client() as c:
            start = await c.get("/api/auth/login")
            cookies = set_cookies(start)
            assert FLOW in cookies and "engram_auth_flow" not in cookies
            assert "Path=/;" in cookies[FLOW] + ";" and "Secure" in cookies[FLOW]
            grant = fake.approve(start.headers["location"], ALICE)
            value = c.cookies.get(FLOW)
        # The plain name isn't read on https.
        async with client() as other:
            r = await other.get(
                "/api/auth/callback", params=grant, headers={"cookie": f"engram_auth_flow={value}"}
            )
            assert r.headers["location"] == "/signed-out?reason=expired"

    async def test_http_uses_the_plain_name_under_api_auth(self, fake):
        await configure()
        async with client(base="http://192.168.1.50:8000") as c:
            start = await c.get("/api/auth/login")
            cookie = set_cookies(start)["engram_auth_flow"]
            assert "Path=/api/auth" in cookie and "Secure" not in cookie
            done = await c.get(
                "/api/auth/callback", params=fake.approve(start.headers["location"], ALICE)
            )
            assert done.headers["location"] == "/"


class TestEnablerIsAdmin:
    """D. Only an admin can complete turning sign-in on."""

    async def test_a_non_admin_cannot_turn_it_on(self, fake):
        await configure(
            enabled=False,
            auth_allowed_groups="family, Engram Admins",
            auth_admin_groups="Engram Admins",
            **PUBLIC,
        )
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, BOB))
            assert done.headers["location"] == "/settings?sign_in=not_admin"
        assert not auth_config.is_enabled()
        async with client() as c:
            url = (await c.post("/api/auth/enable", json=enable_body())).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=enabled"
        assert auth_config.is_enabled()


class TestOnlyVerifiedClaims:
    """E. openid is always asked for; claims come only from the verified ID token."""

    def test_openid_is_added_to_scopes_from_the_environment(self):
        config = auth_config.resolve({}, {"ENGRAM_AUTH_SCOPES": "profile email"})
        assert config.scopes.split()[0] == "openid" and "profile" in config.scopes

    async def test_a_userinfo_object_in_the_token_response_is_ignored(self, fake):
        await configure()
        fake.extra_token_fields = {
            "userinfo": {"sub": "mallory", "name": "Mallory", "groups": ["Engram Admins"]}
        }
        async with client() as c:
            assert (await sign_in(c, fake)).headers["location"] == "/history"
            me = (await c.get("/api/auth/me")).json()
            assert me["user"]["subject"] == "alice-sub" and me["user"]["name"] == "Alice Example"

    async def test_userinfo_without_an_id_token_is_refused(self, fake):
        await configure()
        fake.id_token_mode = "missing"
        fake.extra_token_fields = {"userinfo": {"sub": "mallory", "groups": ["family"]}}
        async with client() as c:
            r = await sign_in(c, fake)
            assert r.headers["location"] == "/signed-out?reason=failed"
            assert (await c.get("/api/jobs")).status_code == 401

    async def test_claims_are_never_read_from_the_token_itself(self, fake):
        config = await configure()
        token = {"id_token": "a.b.c", "userinfo": {"sub": "mallory", "aud": CLIENT_ID}}
        with pytest.raises(ValueError):
            await provider.claims_from_token(None, config, token, None)
        with pytest.raises(ValueError):
            await provider.verify_id_token(None, token, None, {})


async def raw_request(host: bytes, peer=REMOTE, path="/api/jobs") -> int:
    """Send the app a request with a Host header httpx wouldn't send; returns the status."""
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": [(b"host", host)],
        "client": peer,
        "server": ("127.0.0.1", 8000),
        "state": {},
    }
    await app(scope, receive, send)
    return sent[0]["status"]


class TestMalformedHost:
    """F. A malformed Host is "not trusted", never a 500."""

    @pytest.mark.parametrize("host", [b"[::1", b"x:abc", b"rips.test:abc"])
    async def test_while_on_it_gets_401(self, fake, host):
        await configure(auth_public_base_url=BASE)
        assert await raw_request(host, peer=LOOPBACK) == 401
        assert await raw_request(host) == 401

    @pytest.mark.parametrize("host", [b"[::1", b"x:abc"])
    async def test_while_off_it_is_handled_as_usual(self, fake, host):
        assert await raw_request(host, peer=LOOPBACK) == 200

    def test_the_shared_host_check_refuses_it(self):
        from fastapi import HTTPException
        from starlette.requests import Request as StarletteRequest

        from app.api.guards import check_trusted_host

        request = StarletteRequest({"type": "http", "headers": [(b"host", b"[::1")]})
        with pytest.raises(HTTPException) as caught:
            check_trusted_host(request)
        assert caught.value.status_code == 403


class TestSeveralAudiences:
    """G. With more than one audience, azp must name this client."""

    async def test_without_azp_it_is_refused(self, fake):
        await configure()
        fake.id_token_mode = "multi_aud"
        async with client() as c:
            assert (await sign_in(c, fake)).headers["location"] == "/signed-out?reason=failed"

    async def test_with_azp_it_is_accepted(self, fake):
        await configure()
        fake.id_token_mode = "multi_aud_azp"
        async with client() as c:
            assert (await sign_in(c, fake)).headers["location"] == "/history"

    def test_authlib_is_pinned(self):
        import tomllib
        from pathlib import Path

        project = tomllib.loads((Path(__file__).parents[2] / "pyproject.toml").read_text())
        assert "authlib>=1.9.11,<1.10" in project["project"]["dependencies"]


class TestResolvedAddresses:
    """H. Host names that resolve to link-local or metadata addresses are refused."""

    async def test_an_issuer_resolving_to_metadata(self, fake):
        await configure(enabled=False)
        fake.dns = {"auth.test": ["169.254.169.254"]}
        async with client() as c:
            result = (await c.post("/api/auth/test")).json()
        assert result["ok"] is False
        assert result["problems"] == ["The issuer resolves to a link-local or metadata address."]
        assert fake.seen == []  # nothing was fetched

    async def test_an_endpoint_resolving_to_link_local(self, fake):
        await configure(enabled=False)
        fake.metadata_changes = {"token_endpoint": "https://tokens.test/token/"}
        fake.dns = {"tokens.test": ["93.184.216.34", "fe80::1%eth0"]}
        async with client() as c:
            result = (await c.post("/api/auth/test")).json()
            assert result["ok"] is False
            assert any("token_endpoint resolves" in p for p in result["problems"])
        await configure()
        async with client() as c:
            assert (await c.get("/api/auth/login")).status_code == 502
        assert not any("tokens.test" in url for url in fake.seen)

    async def test_ordinary_addresses_pass(self, fake):
        await configure(enabled=False)
        fake.dns = {"auth.test": ["192.168.1.5", "2001:db8::5"]}
        async with client() as c:
            assert (await c.post("/api/auth/test")).json()["ok"] is True
