"""Alerts on a phone (Web Push): endpoint rules, alert texts, encryption, delivery,
the API and the hook into the job event stream.

No network: every push request goes to an httpx.MockTransport or a patched
``web_push.send``. No subprocesses.
"""

import base64
import json
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from httpx import ASGITransport, AsyncClient, MockTransport, Response
from sqlmodel import select

from app.core import web_push
from app.core.web_push import Alert, Delivery, EndpointRefused
from app.main import app
from app.models.app_config import AppConfig
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
from app.models.push import PushDevice, PushVapidKeys
from app.services import push_service
from tests.unit.conftest import _unit_session_factory

FCM = "https://fcm.googleapis.com/fcm/send/abc123SECRETTOKEN"
APPLE = "https://web.push.apple.com/QGsecretpathtoken"
IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
)


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _browser_keys():
    """A browser-side key pair and auth secret, as a real subscription has."""
    private = ec.generate_private_key(ec.SECP256R1())
    point = private.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    auth = b"0123456789abcdef"
    return private, _b64(point), _b64(auth), auth


_, P256DH, AUTH, _AUTH_RAW = _browser_keys()


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


async def _seed_config(tmp_path, **fields) -> None:
    async with _unit_session_factory() as session:
        session.add(
            AppConfig(
                staging_path=str(tmp_path / "staging"),
                library_movies_path=str(tmp_path / "movies"),
                library_tv_path=str(tmp_path / "tv"),
                subtitles_cache_path=str(tmp_path / "cache"),
                **fields,
            )
        )
        await session.commit()


async def _seed_job(**fields) -> int:
    values = {
        "drive_id": "E:",
        "volume_label": "BSG_S1_D2",
        "content_type": ContentType.TV,
        "state": JobState.REVIEW_NEEDED,
        "detected_title": "Battlestar Galactica",
        "detected_season": 1,
        "disc_number": 2,
    }
    values.update(fields)
    async with _unit_session_factory() as session:
        job = DiscJob(**values)
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job.id


async def _add_titles(job_id: int, states: list[TitleState]) -> None:
    async with _unit_session_factory() as session:
        for index, state in enumerate(states):
            session.add(
                DiscTitle(job_id=job_id, title_index=index, duration_seconds=2600, state=state)
            )
        await session.commit()


async def _devices() -> list[PushDevice]:
    async with _unit_session_factory() as session:
        return list((await session.execute(select(PushDevice))).scalars().all())


# --------------------------------------------------------------------------
# The SSRF guard
# --------------------------------------------------------------------------


class TestEndpointRules:
    @pytest.mark.parametrize(
        "endpoint",
        [
            FCM,
            "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
            APPLE,
            "https://api.push.apple.com/3/device/x",
            "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
            "https://FCM.googleapis.com:443/fcm/send/x",
        ],
    )
    def test_known_push_services_are_accepted(self, endpoint):
        assert web_push.check_endpoint(endpoint) == endpoint

    @pytest.mark.parametrize(
        "endpoint",
        [
            "http://fcm.googleapis.com/fcm/send/x",  # not https
            "https://evil.example.com/push",  # unknown host
            "https://fcm.googleapis.com.evil.com/x",  # suffix trick
            "https://evilfcm.googleapis.com/x",  # not the exact host
            "https://push.apple.com/x",  # bare domain of a subdomain rule
            "https://notpush.apple.com.evil.org/x",
            "https://user:pw@fcm.googleapis.com/x",  # credentials
            "https://fcm.googleapis.com:8443/x",  # odd port
            "https://127.0.0.1/x",
            "https://localhost/x",
            "file:///etc/passwd",
            "",
            "https://fcm.googleapis.com/" + "a" * 3000,
        ],
    )
    def test_anything_else_is_refused(self, endpoint):
        with pytest.raises(EndpointRefused):
            web_push.check_endpoint(endpoint)

    def test_keys_must_be_a_p256_point_and_16_byte_secret(self):
        web_push.check_keys(P256DH, AUTH)
        with pytest.raises(EndpointRefused):
            web_push.check_keys(_b64(b"\x04" + b"x" * 10), AUTH)
        with pytest.raises(EndpointRefused):
            web_push.check_keys(P256DH, _b64(b"short"))
        with pytest.raises(EndpointRefused):
            web_push.check_keys("!!!not base64!!!", AUTH)


class TestSmallRules:
    @pytest.mark.parametrize(
        ("ua", "label"),
        [
            (IPHONE_UA, "iPhone · Safari"),
            (
                "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0 Mobile Safari/537.36",
                "Android · Chrome",
            ),
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0 Safari/537.36 Edg/131.0",
                "Windows · Edge",
            ),
            (
                "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
                "Linux · Firefox",
            ),
            (None, "Device · Browser"),
        ],
    )
    def test_label_from_user_agent(self, ua, label):
        assert web_push.label_from_user_agent(ua) == label

    def test_subject_is_the_public_https_origin_or_the_project_url(self):
        assert (
            web_push.vapid_subject("https://rips.example.org/some/path")
            == "https://rips.example.org"
        )
        assert web_push.vapid_subject("http://192.168.1.50:8000") == web_push.FALLBACK_SUBJECT
        assert web_push.vapid_subject("https://10.0.0.5") == web_push.FALLBACK_SUBJECT
        assert web_push.vapid_subject("https://localhost") == web_push.FALLBACK_SUBJECT
        assert web_push.vapid_subject("") == web_push.FALLBACK_SUBJECT
        assert "@" not in web_push.FALLBACK_SUBJECT

    def test_backoff_doubles_after_three_failures_and_is_capped(self):
        assert push_service.backoff_seconds(2) == 0
        assert push_service.backoff_seconds(3) == 300
        assert push_service.backoff_seconds(4) == 600
        assert push_service.backoff_seconds(40) == push_service.BACKOFF_MAX_SECONDS


# --------------------------------------------------------------------------
# What an alert says
# --------------------------------------------------------------------------


def _job(**fields) -> DiscJob:
    values = {
        "id": 7,
        "drive_id": "E:",
        "volume_label": "BSG_S1_D2",
        "content_type": ContentType.TV,
        "state": JobState.REVIEW_NEEDED,
        "detected_title": "Battlestar Galactica",
        "detected_season": 1,
        "disc_number": 2,
    }
    values.update(fields)
    return DiscJob(**values)


def _title(state: TitleState, **fields) -> DiscTitle:
    return DiscTitle(
        job_id=7,
        title_index=fields.pop("title_index", 0),
        duration_seconds=2600,
        state=state,
        **fields,
    )


class TestAlertText:
    def test_review_after_the_rip_counts_tracks_to_check(self):
        titles = [
            _title(TitleState.REVIEW),
            _title(TitleState.REVIEW),
            _title(TitleState.COMPLETED),
            _title(TitleState.REVIEW),
        ]
        alert = web_push.build_alert(_job(), titles, "review")
        assert alert.title == "Battlestar Galactica S1 disc 2 needs you"
        assert alert.body == "3 tracks to check"
        assert alert.url == "/review/7"
        assert alert.tag == "engram-job-7"
        assert alert.urgency == "high"

    def test_held_before_the_rip(self):
        job = _job(
            review_reason="Holding before the rip. Skip the tracks you don't want, then start the rip."
        )
        alert = web_push.build_alert(job, [_title(TitleState.PENDING)], "review")
        assert alert.body == "Held before the rip. Start it when ready."

    def test_a_question_before_the_rip(self):
        job = _job(review_reason="Could not determine title. Please enter the title to continue.")
        alert = web_push.build_alert(job, [_title(TitleState.PENDING)], "review")
        assert alert.body == "A question before the rip."

    def test_completed_is_added_to_the_library(self):
        titles = [
            _title(
                TitleState.COMPLETED, title_index=i, matched_episode=f"S01E0{i + 1}", is_extra=False
            )
            for i in range(3)
        ]
        alert = web_push.build_alert(_job(state=JobState.COMPLETED), titles, "completed")
        assert alert.title == "Battlestar Galactica S1 disc 2 added to the library"
        assert alert.body == "S01E01-E03 (3 episodes)"
        assert alert.url == "/history/7"
        for word in ("file", "!"):
            assert word not in alert.title + alert.body

    def test_failed_movie_uses_the_first_sentence_of_the_error(self):
        job = _job(
            content_type=ContentType.MOVIE,
            detected_title="Inception",
            state=JobState.FAILED,
            error_message="Disc unreadable. MakeMKV said something long after that.",
        )
        alert = web_push.build_alert(job, [], "failed")
        assert alert.title == "Inception failed"
        assert alert.body == "Disc unreadable."

    def test_no_alert_for_other_events(self):
        assert web_push.build_alert(_job(), [], "ripped") is None


# --------------------------------------------------------------------------
# Encryption, signature and the POST
# --------------------------------------------------------------------------


def _vapid_pem() -> str:
    _, pem = push_service._generate_keys()
    return pem


class TestDelivery:
    def test_request_is_aes128gcm_for_the_browser_and_vapid_signed(self):
        import http_ece

        browser_private, p256dh, auth, auth_raw = _browser_keys()
        alert = Alert("T", "B", "/review/1", "engram-job-1", "high")
        body, headers = web_push.build_request(
            FCM, p256dh, auth, alert, _vapid_pem(), "https://x.example.org"
        )
        assert headers["Content-Encoding"] == "aes128gcm"
        assert headers["Urgency"] == "high"
        assert headers["Topic"] == "engram-job-1"
        assert headers["Authorization"].startswith("vapid t=")
        plain = http_ece.decrypt(
            body, private_key=browser_private, auth_secret=auth_raw, version="aes128gcm"
        )
        assert json.loads(plain) == {
            "title": "T",
            "body": "B",
            "url": "/review/1",
            "tag": "engram-job-1",
        }

    def test_the_vapid_token_names_the_push_service_and_no_email(self):
        _, p256dh, auth, _ = _browser_keys()
        _, headers = web_push.build_request(
            FCM, p256dh, auth, web_push.TEST_ALERT, _vapid_pem(), web_push.FALLBACK_SUBJECT
        )
        token = headers["Authorization"].split("t=", 1)[1].split(",", 1)[0]
        claims = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "=="))
        assert claims["aud"] == "https://fcm.googleapis.com"
        assert claims["sub"] == web_push.FALLBACK_SUBJECT

    @staticmethod
    def _client(status: int, calls: list, headers: dict | None = None) -> httpx.AsyncClient:
        def handler(request: httpx.Request) -> Response:
            calls.append(request)
            return Response(status, headers=headers or {})

        return httpx.AsyncClient(transport=MockTransport(handler))

    @pytest.mark.parametrize(
        ("status", "ok", "gone"),
        [(201, True, False), (410, False, True), (404, False, True), (500, False, False)],
    )
    async def test_status_handling(self, status, ok, gone):
        calls: list = []
        async with self._client(status, calls) as c:
            result = await web_push.send(
                FCM,
                P256DH,
                AUTH,
                web_push.TEST_ALERT,
                _vapid_pem(),
                "https://x.example.org",
                client=c,
            )
        assert (result.ok, result.gone, result.status) == (ok, gone, status)
        assert len(calls) == 1
        assert "SECRETTOKEN" not in result.error

    async def test_a_redirect_is_never_followed(self):
        calls: list = []
        async with self._client(302, calls, {"location": "http://169.254.169.254/latest"}) as c:
            result = await web_push.send(
                FCM,
                P256DH,
                AUTH,
                web_push.TEST_ALERT,
                _vapid_pem(),
                "https://x.example.org",
                client=c,
            )
        assert not result.ok and result.status == 302
        assert len(calls) == 1

    async def test_a_timeout_is_a_failure_not_an_exception(self):
        def handler(request):
            raise httpx.ReadTimeout("slow", request=request)

        async with httpx.AsyncClient(transport=MockTransport(handler)) as c:
            result = await web_push.send(
                FCM,
                P256DH,
                AUTH,
                web_push.TEST_ALERT,
                _vapid_pem(),
                "https://x.example.org",
                client=c,
            )
        assert not result.ok and "in time" in result.error
        assert "SECRETTOKEN" not in result.error

    async def test_a_stored_endpoint_off_the_list_is_not_contacted(self):
        calls: list = []
        async with self._client(201, calls) as c:
            result = await web_push.send(
                "https://evil.example.com/x",
                P256DH,
                AUTH,
                web_push.TEST_ALERT,
                _vapid_pem(),
                "https://x.example.org",
                client=c,
            )
        assert not result.ok
        assert calls == []


# --------------------------------------------------------------------------
# The API
# --------------------------------------------------------------------------


class TestApi:
    async def test_off_by_default_with_no_key(self, client, tmp_path):
        await _seed_config(tmp_path)
        state = (await client.get("/api/push")).json()
        assert state == {"enabled": False, "public_key": None, "device_count": 0}
        config = (await client.get("/api/config")).json()
        assert config["push_enabled"] is False
        assert config["push_notify_review"] is True
        assert config["push_notify_completed"] is True
        assert config["push_notify_failed"] is True
        async with _unit_session_factory() as session:
            assert (await session.execute(select(PushVapidKeys))).first() is None

    async def test_start_makes_one_key_pair_and_never_serves_the_private_key(
        self, client, tmp_path
    ):
        await _seed_config(tmp_path)
        first = (await client.post("/api/push/start")).json()
        second = (await client.post("/api/push/start")).json()
        assert first["enabled"] is True
        assert first["public_key"] and first["public_key"] == second["public_key"]
        assert len(base64.urlsafe_b64decode(first["public_key"] + "=")) == 65
        async with _unit_session_factory() as session:
            rows = (await session.execute(select(PushVapidKeys))).scalars().all()
        assert len(rows) == 1
        private_body = rows[0].private_key_pem.split("-----")[2].strip().splitlines()[0]
        for path in ("/api/push", "/api/config", "/api/push/devices", "/openapi.json"):
            text = (await client.get(path)).text
            assert "PRIVATE KEY" not in text
            assert private_body not in text

    async def test_subscribe_needs_alerts_started(self, client, tmp_path):
        await _seed_config(tmp_path)
        resp = await client.post(
            "/api/push/devices", json={"endpoint": FCM, "keys": {"p256dh": P256DH, "auth": AUTH}}
        )
        assert resp.status_code == 409

    async def test_subscribe_refuses_an_unknown_push_host(self, client, tmp_path):
        await _seed_config(tmp_path)
        await client.post("/api/push/start")
        resp = await client.post(
            "/api/push/devices",
            json={
                "endpoint": "https://attacker.example.com/hook",
                "keys": {"p256dh": P256DH, "auth": AUTH},
            },
        )
        assert resp.status_code == 422
        assert "push service" in resp.json()["detail"]
        assert await _devices() == []

    async def test_device_lifecycle(self, client, tmp_path):
        await _seed_config(tmp_path)
        await client.post("/api/push/start")
        resp = await client.post(
            "/api/push/devices",
            json={"endpoint": APPLE, "keys": {"p256dh": P256DH, "auth": AUTH}},
            headers={"user-agent": IPHONE_UA},
        )
        assert resp.status_code == 201
        device = resp.json()
        assert device["label"] == "iPhone · Safari"
        assert device["service"] == "Apple"
        assert device["endpoint_tag"] == web_push.endpoint_tag(APPLE)
        assert "endpoint" not in device and "p256dh" not in device and "auth" not in device

        # Subscribing again with the same endpoint updates, not duplicates.
        again = await client.post(
            "/api/push/devices", json={"endpoint": APPLE, "keys": {"p256dh": P256DH, "auth": AUTH}}
        )
        assert again.json()["id"] == device["id"]
        listed = (await client.get("/api/push/devices")).json()
        assert [d["id"] for d in listed] == [device["id"]]
        assert "QGsecretpathtoken" not in (await client.get("/api/push/devices")).text

        renamed = await client.patch(
            f"/api/push/devices/{device['id']}", json={"label": "  Matt's   phone "}
        )
        assert renamed.json()["label"] == "Matt's phone"
        assert (
            await client.patch(f"/api/push/devices/{device['id']}", json={"label": "  "})
        ).status_code == 422

        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            test = (await client.post(f"/api/push/devices/{device['id']}/test")).json()
        assert test["sent"] is True
        assert spy.await_args.args[0] == APPLE
        assert spy.await_args.args[3] == web_push.TEST_ALERT

        assert (await client.delete(f"/api/push/devices/{device['id']}")).status_code == 204
        assert (await client.delete(f"/api/push/devices/{device['id']}")).status_code == 404
        assert (await client.post(f"/api/push/devices/{device['id']}/test")).status_code == 404

    async def test_test_send_to_a_gone_device_removes_it(self, client, tmp_path):
        await _seed_config(tmp_path)
        await client.post("/api/push/start")
        device = (
            await client.post(
                "/api/push/devices",
                json={"endpoint": FCM, "keys": {"p256dh": P256DH, "auth": AUTH}},
            )
        ).json()
        gone = Delivery(
            False, 410, gone=True, error="fcm.googleapis.com says the device unsubscribed"
        )
        with patch.object(web_push, "send", new=AsyncMock(return_value=gone)):
            test = (await client.post(f"/api/push/devices/{device['id']}/test")).json()
        assert test == {"sent": False, "removed": True, "message": test["message"]}
        assert await _devices() == []

    async def test_a_cross_site_post_is_refused(self, client, tmp_path):
        await _seed_config(tmp_path)
        await client.post("/api/push/start")
        resp = await client.post(
            "/api/push/devices",
            json={"endpoint": FCM, "keys": {"p256dh": P256DH, "auth": AUTH}},
            headers={"sec-fetch-site": "cross-site", "origin": "https://evil.example.com"},
        )
        assert resp.status_code == 403
        assert await _devices() == []
        resp = await client.post("/api/push/start", headers={"origin": "https://evil.example.com"})
        assert resp.status_code == 403

    async def test_settings_export_has_no_key_and_no_master_switch(self, tmp_path):
        from app.services.config_transfer import build_export

        await _seed_config(tmp_path, push_enabled=True)
        await push_service.ensure_keys()
        export = await build_export(include_secrets=True)
        text = json.dumps(export)
        assert "PRIVATE KEY" not in text
        assert "vapid" not in text.lower()
        assert "push_enabled" not in text
        assert "push_notify_review" in text


# --------------------------------------------------------------------------
# Job events
# --------------------------------------------------------------------------


async def _with_devices(tmp_path, *endpoints, **config) -> None:
    await _seed_config(tmp_path, **config)
    await push_service.ensure_keys()
    for endpoint in endpoints:
        await push_service.save_device(endpoint, P256DH, AUTH, IPHONE_UA)


class TestJobEvents:
    async def test_nothing_is_sent_when_alerts_are_off(self, tmp_path):
        await _with_devices(tmp_path, FCM, push_enabled=False)
        job_id = await _seed_job()
        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "review")
        spy.assert_not_awaited()

    async def test_off_by_default_reads_no_keys_and_makes_none(self, tmp_path):
        await _seed_config(tmp_path)
        job_id = await _seed_job()
        with patch.object(push_service, "get_keys", new=AsyncMock()) as keys:
            await push_service.send_job_event(job_id, "review")
        keys.assert_not_awaited()

    async def test_review_goes_to_every_device(self, tmp_path):
        await _with_devices(tmp_path, FCM, APPLE, push_enabled=True)
        job_id = await _seed_job()
        await _add_titles(job_id, [TitleState.REVIEW, TitleState.REVIEW, TitleState.COMPLETED])
        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "review")
        assert sorted(c.args[0] for c in spy.await_args_list) == sorted([FCM, APPLE])
        alert = spy.await_args.args[3]
        assert alert.title == "Battlestar Galactica S1 disc 2 needs you"
        assert alert.body == "2 tracks to check"
        assert all(d.last_success_at is not None for d in await _devices())

    async def test_an_event_switched_off_is_not_sent(self, tmp_path):
        await _with_devices(tmp_path, FCM, push_enabled=True, push_notify_failed=False)
        job_id = await _seed_job(state=JobState.FAILED, error_message="Disc unreadable.")
        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "failed")
            await push_service.send_job_event(job_id, "ripped")
        spy.assert_not_awaited()

    async def test_gone_devices_are_removed_and_failing_ones_rest(self, tmp_path):
        await _with_devices(tmp_path, FCM, APPLE, push_enabled=True)
        job_id = await _seed_job(state=JobState.COMPLETED)

        async def fake_send(endpoint, *args, **kwargs):
            if endpoint == FCM:
                return Delivery(False, 410, gone=True, error="gone")
            return Delivery(False, 500, error="web.push.apple.com answered 500")

        with patch.object(web_push, "send", new=AsyncMock(side_effect=fake_send)):
            for _ in range(push_service.BACKOFF_AFTER):
                await push_service.send_job_event(job_id, "completed")
        devices = await _devices()
        assert [d.endpoint for d in devices] == [APPLE]
        assert devices[0].consecutive_failures == push_service.BACKOFF_AFTER
        assert push_service.is_resting(devices[0])

        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "completed")
        spy.assert_not_awaited()
        later = devices[0].last_failure_at + timedelta(seconds=push_service.backoff_seconds(3) + 1)
        assert not push_service.is_resting(devices[0], later)

    async def test_errors_never_escape(self, tmp_path):
        await _with_devices(tmp_path, FCM, push_enabled=True)
        job_id = await _seed_job()
        with patch.object(web_push, "send", new=AsyncMock(side_effect=RuntimeError("boom"))):
            await push_service.send_job_event(job_id, "review")  # does not raise

    async def test_the_job_event_stream_feeds_discord_and_alerts(self):
        from app.services.job_manager import job_manager

        with (
            patch.object(job_manager, "_send_discord_notification", new=AsyncMock()) as discord,
            patch.object(push_service, "send_job_event", new=AsyncMock()) as alerts,
        ):
            await job_manager._send_discord_notification_for_state(5, JobState.REVIEW_NEEDED)
            await job_manager._send_discord_notification_for_state(6, JobState.COMPLETED)
            await job_manager._send_discord_notification_for_state(7, JobState.FAILED)
        assert [c.args for c in alerts.await_args_list] == [
            (5, "review"),
            (6, "completed"),
            (7, "failed"),
        ]
        assert discord.await_count == 3


def test_config_namespace_with_nulls_reads_events_as_on():
    config = SimpleNamespace(
        push_notify_review=None, push_notify_completed=None, push_notify_failed=False
    )
    assert push_service._event_enabled(config, "review")
    assert push_service._event_enabled(config, "completed")
    assert not push_service._event_enabled(config, "failed")
    assert not push_service._event_enabled(config, "ripped")
