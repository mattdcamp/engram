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
from joserfc.jwk import RSAKey
from sqlmodel import select
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from app.auth import config as auth_config
from app.auth import provider, sessions
from app.auth.middleware import SignInMiddleware
from app.auth.urls import safe_next
from app.database import get_session
from app.main import app
from app.models.app_config import AppConfig
from app.models.auth_session import AuthSession
from tests.unit.conftest import _unit_session_factory

ISSUER = "https://auth.test/application/o/engram/"
CLIENT_ID = "engram-client"
CLIENT_SECRET = "engram-secret"
BASE = "https://rips.test"
REMOTE = ("203.0.113.5", 50123)
LOOPBACK = ("127.0.0.1", 50124)

_KEY = RSAKey.generate_key(2048, parameters={"kid": "k1", "use": "sig", "alg": "RS256"})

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
        self.app = Starlette(
            routes=[
                Route("/application/o/engram/.well-known/openid-configuration", self.discovery),
                Route("/application/o/engram/jwks/", self.jwks),
                Route("/application/o/token/", self.token, methods=["POST"]),
                Route("/application/o/userinfo/", self.userinfo, methods=["GET", "POST"]),
            ]
        )

    async def discovery(self, request: Request) -> JSONResponse:
        return JSONResponse(
            {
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
        )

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
        id_token = jwt.encode({"alg": "RS256", "kid": "k1"}, id_claims, _KEY)
        access_token = secrets.token_urlsafe(16)
        self.access_tokens[access_token] = grant["claims"]
        return JSONResponse(
            {
                "access_token": access_token,
                "token_type": "Bearer",
                "expires_in": 300,
                "id_token": id_token,
            }
        )

    async def userinfo(self, request: Request) -> JSONResponse:
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        claims = self.access_tokens.get(token)
        if claims is None:
            return JSONResponse({"error": "invalid_token"}, status_code=401)
        return JSONResponse(claims)


@pytest.fixture
def fake(monkeypatch):
    for _, env in auth_config.FIELDS.values():
        monkeypatch.delenv(env, raising=False)
    fp = FakeProvider()
    provider.set_transport_for_tests(httpx2.ASGITransport(app=fp.app))
    auth_config.reset_for_tests()
    sessions.clear_cache()

    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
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


async def ws_handshake(headers: list[tuple[bytes, bytes]], peer=REMOTE) -> dict:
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
        "headers": [(b"host", b"rips.test"), *headers],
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
            flow = set_cookies(start)["engram_auth_flow"]
            assert "Path=/api/auth" in flow and "HttpOnly" in flow and "Secure" in flow
            assert "samesite=lax" in flow.lower()
            query = parse_qs(urlsplit(start.headers["location"]).query)
            assert query["redirect_uri"] == ["https://rips.test/api/auth/callback"]

            grant = fake.approve(start.headers["location"], ALICE)
            done = await c.get("/api/auth/callback", params=grant)
            assert done.status_code == 302
            assert done.headers["location"] == "/history?x=1"
            cookie = set_cookies(done)["engram_session"]
            assert "HttpOnly" in cookie and "Secure" in cookie and "Path=/" in cookie
            assert "samesite=lax" in cookie.lower()
            assert f"Max-Age={168 * 3600}" in cookie
            value = c.cookies.get("engram_session")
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
            assert "engram_session" not in c.cookies
            assert (await c.get("/api/jobs")).status_code == 401

    async def test_nonce_mismatch_is_refused(self, fake):
        await configure()
        fake.nonce_override = "some-other-nonce"
        async with client() as c:
            r = await sign_in(c, fake)
            assert r.headers["location"] == "/signed-out?reason=failed"
            assert "engram_session" not in c.cookies

    async def test_callback_without_the_flow_cookie_is_refused(self, fake):
        await configure()
        async with client() as c:
            start = await c.get("/api/auth/login")
            grant = fake.approve(start.headers["location"], ALICE)
        async with client() as other_browser:
            r = await other_browser.get("/api/auth/callback", params=grant)
            assert r.headers["location"] == "/signed-out?reason=expired"
            assert "engram_session" not in other_browser.cookies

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
            assert "engram_session" not in c.cookies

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
            r = await c.get("/api/jobs", headers={"cookie": f"engram_session={value}"})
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
        forged = await ws_handshake([(b"cookie", b"engram_session=abc.def.ghi")])
        assert forged["type"] == "websocket.close"
        value = await a_session(config)
        accepted = await ws_handshake([(b"cookie", f"engram_session={value}".encode())])
        assert accepted["type"] == "websocket.accept"

    async def test_cross_site_guard_still_applies(self, fake):
        config = await configure()
        value = await a_session(config)
        async with client() as c:
            r = await c.post(
                "/api/auth/logout",
                headers={"cookie": f"engram_session={value}", "Sec-Fetch-Site": "cross-site"},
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
        assert (await ws_handshake([], peer=LOOPBACK))["type"] == "websocket.accept"

    async def test_a_proxied_loopback_request_is_not_trusted(self, fake):
        await configure()
        async with client(peer=LOOPBACK) as c:
            for header in ("X-Forwarded-For", "X-Real-IP", "Forwarded"):
                r = await c.get("/api/jobs", headers={header: "203.0.113.9"})
                assert r.status_code == 401, header

    async def test_trusted_networks(self, fake):
        await configure(auth_trusted_networks="192.168.1.0/24, fd00::/8")
        async with client(peer=("192.168.1.20", 5000)) as c:
            assert (await c.get("/api/jobs")).status_code == 200
            assert (await c.get("/api/auth/me")).json()["access"] == "trusted-network"
        async with client(peer=("192.168.2.20", 5000)) as c:
            assert (await c.get("/api/jobs")).status_code == 401
        async with client(peer=("192.168.1.20", 5000)) as c:
            r = await c.get("/api/jobs", headers={"X-Forwarded-For": "8.8.8.8"})
            assert r.status_code == 401


class TestSessions:
    async def test_expired_session_is_refused(self, fake):
        config = await configure()
        value = await a_session(config)
        headers = {"cookie": f"engram_session={value}"}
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
            assert "Max-Age=7200" in set_cookies(done)["engram_session"]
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
            r = await c.get("/api/jobs", headers={"cookie": f"engram_session={tampered}"})
            assert r.status_code == 401

    async def test_another_provider_s_session_is_refused(self, fake):
        config = await configure()
        value = await a_session(config)
        await auth_config.write(auth_client_id="another-client")
        await auth_config.reload()
        async with client() as c:
            r = await c.get("/api/jobs", headers={"cookie": f"engram_session={value}"})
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
            value = c.cookies.get("engram_session")
            r = await c.post("/api/auth/logout", json={})
            assert r.json() == {"redirect": "/signed-out"}
            cleared = set_cookies(r)["engram_session"]
            assert "Max-Age=0" in cleared or "expires=" in cleared.lower()
            r2 = await c.get("/api/jobs", headers={"cookie": f"engram_session={value}"})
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
            r = await c.put(
                "/api/auth/settings",
                json={"issuer": ISSUER, "client_id": CLIENT_ID, "client_secret": "s3cret"},
            )
            assert r.status_code == 200
            s = r.json()
            assert s["client_secret"] == "***" and s["complete"] is True
            assert s["redirect_uri"] == "https://rips.test/api/auth/callback"
            assert s["enabled"] is False
            await c.put("/api/auth/settings", json={"client_secret": "***"})
            await c.put("/api/auth/settings", json={"client_secret": ""})
            assert auth_config.current().client_secret == "s3cret"
            await c.put("/api/auth/settings", json={"clear_client_secret": True})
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
        headers = {"cookie": f"engram_session={value}"}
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


class TestEnableSafely:
    async def test_enable_turns_on_only_after_a_real_sign_in(self, fake):
        await configure(enabled=False)
        async with client() as c:
            r = await c.post("/api/auth/enable")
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
        await configure(enabled=False)
        fake.client_secret = "something-else"
        async with client() as c:
            r = await c.post("/api/auth/enable")
            assert r.status_code == 400
            assert "refused the client" in r.json()["detail"]
        assert not auth_config.is_enabled()

    async def test_a_failed_sign_in_leaves_it_off(self, fake):
        await configure(enabled=False)
        fake.nonce_override = "wrong"
        async with client() as c:
            url = (await c.post("/api/auth/enable")).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=failed"
        assert not auth_config.is_enabled()

    async def test_a_user_the_groups_shut_out_cannot_turn_it_on(self, fake):
        await configure(enabled=False, auth_allowed_groups="admins")
        async with client() as c:
            url = (await c.post("/api/auth/enable")).json()["redirect"]
            done = await c.get("/api/auth/callback", params=fake.approve(url, BOB))
            assert done.headers["location"] == "/settings?sign_in=denied"
        assert not auth_config.is_enabled()

    async def test_settings_changed_mid_flow_leave_it_off(self, fake):
        await configure(enabled=False)
        async with client() as c:
            url = (await c.post("/api/auth/enable")).json()["redirect"]
            await c.put("/api/auth/settings", json={"client_id": "changed"})
            done = await c.get("/api/auth/callback", params=fake.approve(url, ALICE))
            assert done.headers["location"] == "/settings?sign_in=failed"
        assert not auth_config.is_enabled()

    async def test_enable_needs_the_public_host(self, fake):
        await configure(enabled=False, auth_public_base_url="https://rips.test")
        async with client(base="http://192.168.1.50:8000") as c:
            r = await c.post("/api/auth/enable")
            assert r.status_code == 409
            assert "https://rips.test" in r.json()["detail"]

    async def test_disable_ends_every_session(self, fake):
        config = await configure()
        value = await a_session(config)
        headers = {"cookie": f"engram_session={value}"}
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
            assert "Secure" in set_cookies(start)["engram_auth_flow"]
            query = parse_qs(urlsplit(start.headers["location"]).query)
            assert query["redirect_uri"] == ["https://rips.test/api/auth/callback"]


def test_flow_cookie_is_small_and_signed():
    secret = "x" * 48
    value = sessions.dump_flow(secret, {"_state_engram_abc": {"data": {"nonce": "n"}}})
    assert sessions.load_flow(secret, value)["_state_engram_abc"]["data"]["nonce"] == "n"
    assert sessions.load_flow("y" * 48, value) is None
    assert sessions.load_flow(secret, value + "x") is None
