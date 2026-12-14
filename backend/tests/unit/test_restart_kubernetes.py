"""Restart in a Kubernetes pod, and who may restart while sign-in is on."""

import ipaddress
import signal
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from app.auth import config as auth_config
from app.auth.sessions import SignedInUser
from app.core import restarter
from app.core.updater import UpdateError
from app.main import app

HDR = {"X-Engram-Request": "1"}
# Through the gateway: a pod-network peer, a proxy header and a host name.
GATEWAY = {
    "peer": ("10.42.0.7", 50000),
    "headers": {"Host": "rips.example.org", "X-Forwarded-For": "203.0.113.9"},
}
# From Engram's own machine: loopback peer, loopback Host, not proxied.
LOOPBACK = {"peer": ("127.0.0.1", 50000), "headers": {"Host": "localhost:8000"}}
# From a trusted network, straight to the pod IP: sign-in is skipped by address.
TRUSTED_LAN = {"peer": ("192.168.1.20", 50000), "headers": {"Host": "192.168.1.5:8000"}}


def _user(groups: tuple[str, ...]) -> SignedInUser:
    return SignedInUser(
        subject="u1",
        name="Someone",
        email="someone@example.org",
        groups=groups,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        id_hash="h",
        provider_key="https://idp.example.org engram",
    )


ADMIN = _user(("Engram Admins",))
MEMBER = _user(("Family",))


@pytest.fixture
def sign_in_on():
    """Sign-in on, admins = "Engram Admins", 192.168.1.0/24 trusted."""
    auth_config._state.enabled = True
    auth_config._state.config = auth_config.AuthConfig(
        enabled=True,
        issuer="https://idp.example.org",
        client_id="engram",
        allowed_groups=("Engram Admins", "Family"),
        admin_groups=("Engram Admins",),
        trusted_networks=(ipaddress.ip_network("192.168.1.0/24"),),
    )
    yield
    auth_config.reset_for_tests()


@pytest.fixture
def kubernetes(monkeypatch):
    monkeypatch.setenv("KUBERNETES_SERVICE_HOST", "10.43.0.1")
    with patch.object(restarter, "is_frozen", return_value=False):
        yield


def _client(where: dict) -> AsyncClient:
    return AsyncClient(
        transport=ASGITransport(app=app, client=where["peer"]),
        base_url="http://test",
        headers=where["headers"],
    )


async def _call(
    where: dict, *, user: SignedInUser | None = None, lan: bool = False, post: bool = True
):
    """POST /api/restart (or GET the status) with a disc-free server and the exit patched."""
    with (
        patch("app.auth.middleware.current_user", new=AsyncMock(return_value=user)),
        patch(
            "app.services.config_service.get_config",
            new=AsyncMock(return_value=SimpleNamespace(allow_lan_access=lan)),
        ),
        patch("app.api.routes.update_checker._check_no_active_jobs", new=AsyncMock()),
        patch("app.api.routes.exit_for_kubernetes_restart") as exit_,
        patch("app.api.routes.restart_now") as relaunch,
    ):
        async with _client(where) as client:
            if post:
                resp = await client.post("/api/restart", headers=HDR)
            else:
                resp = await client.get("/api/restart/status")
    return resp, exit_, relaunch


class TestMode:
    def test_kubernetes_can_restart(self, kubernetes):
        s = restarter.restart_support()
        assert (s.mode, s.can_restart, s.hint) == ("kubernetes", True, "")

    def test_packaged_wins_over_kubernetes(self, monkeypatch):
        monkeypatch.setenv("KUBERNETES_SERVICE_HOST", "10.43.0.1")
        with patch.object(restarter, "is_frozen", return_value=True):
            assert restarter.restart_support().mode == "packaged"

    def test_plain_docker_and_source_unchanged(self, monkeypatch):
        monkeypatch.delenv("KUBERNETES_SERVICE_HOST", raising=False)
        with patch.object(restarter, "is_frozen", return_value=False):
            with patch("os.path.exists", return_value=True):
                docker = restarter.restart_support()
            with patch("os.path.exists", return_value=False):
                source = restarter.restart_support()
        assert docker.mode == "docker" and not docker.can_restart
        assert source.mode == "source" and not source.can_restart

    def test_blank_variable_is_not_kubernetes(self, monkeypatch):
        monkeypatch.setenv("KUBERNETES_SERVICE_HOST", "")
        assert not restarter.in_kubernetes()


class TestExit:
    def test_sends_sigterm_to_itself_with_a_forced_exit_behind_it(self):
        with (
            patch("app.core.restarter.os.kill") as kill,
            patch("app.core.restarter.os.getpid", return_value=4242),
            patch("app.core.restarter.threading.Timer") as timer,
        ):
            restarter.exit_for_kubernetes_restart()
        kill.assert_called_once_with(4242, signal.SIGTERM)
        timer.assert_called_once_with(
            restarter.KUBERNETES_EXIT_GRACE_SECONDS, restarter._force_exit
        )
        assert timer.return_value.daemon is True
        timer.return_value.start.assert_called_once()


class TestKubernetesRestartEndpoint:
    async def test_admin_through_the_gateway_restarts_after_the_response(
        self, sign_in_on, kubernetes
    ):
        # The real exit function runs; only the signal and the timer are patched.
        with (
            patch("app.auth.middleware.current_user", new=AsyncMock(return_value=ADMIN)),
            patch("app.api.routes.update_checker._check_no_active_jobs", new=AsyncMock()),
            patch("app.core.restarter.os.kill") as kill,
            patch("app.core.restarter.threading.Timer"),
            patch("app.api.routes.restart_now") as relaunch,
        ):
            async with _client(GATEWAY) as client:
                resp = await client.post("/api/restart", headers=HDR)
        assert resp.status_code == 200 and resp.json() == {"ok": True}
        kill.assert_called_once()
        assert kill.call_args.args[1] == signal.SIGTERM
        relaunch.assert_not_called()

    async def test_status_says_kubernetes(self, sign_in_on, kubernetes):
        resp, _, _ = await _call(GATEWAY, user=ADMIN, post=False)
        assert resp.status_code == 200
        assert resp.json() == {
            "mode": "kubernetes",
            "can_restart": True,
            "hint": "",
            "active_jobs": False,
        }

    async def test_refused_while_a_disc_is_busy(self, sign_in_on, kubernetes):
        busy = AsyncMock(side_effect=UpdateError("A disc operation is in progress."))
        with (
            patch("app.auth.middleware.current_user", new=AsyncMock(return_value=ADMIN)),
            patch("app.api.routes.update_checker._check_no_active_jobs", new=busy),
            patch("app.api.routes.exit_for_kubernetes_restart") as exit_,
        ):
            async with _client(GATEWAY) as client:
                resp = await client.post("/api/restart", headers=HDR)
        assert resp.status_code == 409
        exit_.assert_not_called()

    async def test_header_still_required(self, sign_in_on, kubernetes):
        with (
            patch("app.auth.middleware.current_user", new=AsyncMock(return_value=ADMIN)),
            patch("app.api.routes.update_checker._check_no_active_jobs", new=AsyncMock()),
            patch("app.api.routes.exit_for_kubernetes_restart") as exit_,
        ):
            async with _client(GATEWAY) as client:
                resp = await client.post("/api/restart")
        assert resp.status_code == 403
        exit_.assert_not_called()


class TestGuardMatrix:
    # Sign-in off: exactly as before.
    async def test_off_gateway_host_name_is_refused_even_with_lan_on(self, kubernetes):
        resp, exit_, _ = await _call(GATEWAY, lan=True)
        assert resp.status_code == 403
        exit_.assert_not_called()

    async def test_off_status_needs_lan_access_from_another_machine(self, kubernetes):
        refused, _, _ = await _call(GATEWAY, lan=False, post=False)
        allowed, _, _ = await _call(GATEWAY, lan=True, post=False)
        assert refused.status_code == 403 and allowed.status_code == 200

    async def test_off_lan_ip_host_with_lan_on_is_allowed(self, kubernetes):
        resp, exit_, _ = await _call(TRUSTED_LAN, lan=True)
        assert resp.status_code == 200
        exit_.assert_called_once()

    async def test_off_loopback_is_allowed(self, kubernetes):
        resp, exit_, _ = await _call(LOOPBACK)
        assert resp.status_code == 200
        exit_.assert_called_once()

    # Sign-in on.
    async def test_on_admin_is_allowed(self, sign_in_on, kubernetes):
        resp, exit_, _ = await _call(GATEWAY, user=ADMIN)
        assert resp.status_code == 200
        exit_.assert_called_once()

    async def test_on_non_admin_is_refused_even_with_lan_on(self, sign_in_on, kubernetes):
        resp, exit_, _ = await _call(GATEWAY, user=MEMBER, lan=True)
        status, _, _ = await _call(GATEWAY, user=MEMBER, lan=True, post=False)
        assert resp.status_code == 403 and "Only an admin" in resp.json()["detail"]
        assert status.status_code == 403
        exit_.assert_not_called()

    async def test_on_trusted_network_without_a_session_is_refused(self, sign_in_on, kubernetes):
        resp, exit_, _ = await _call(TRUSTED_LAN, user=None, lan=True)
        status, _, _ = await _call(TRUSTED_LAN, user=None, lan=True, post=False)
        assert resp.status_code == 403 and status.status_code == 403
        exit_.assert_not_called()

    async def test_on_loopback_is_allowed(self, sign_in_on, kubernetes):
        resp, exit_, _ = await _call(LOOPBACK, user=None)
        assert resp.status_code == 200
        exit_.assert_called_once()
