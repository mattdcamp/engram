"""Hardening for a public deployment behind a gateway single sign-on.

Covers: staging delete/import confined to the staging root, the saved AI key
never lent to a caller-chosen base URL, tool paths checked on config save, and
the cross-site request guard. No network, no subprocesses.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route, WebSocketRoute
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.api.config_models import validate_config_update
from app.api.cross_site import CrossSiteGuardMiddleware
from app.api.routes import require_localhost_or_lan
from app.database import get_session
from app.main import app
from app.models import DiscJob
from app.models.disc_job import ContentType, JobState
from tests.unit.conftest import _unit_session_factory

MKV_BYTES = b"\x1a\x45\xdf\xa3" + b"\x00" * 1024


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


@pytest.fixture
def staging_root(tmp_path):
    root = tmp_path / "staging"
    root.mkdir()
    config = SimpleNamespace(staging_path=str(root))
    with patch("app.services.config_service.get_config", new=AsyncMock(return_value=config)):
        yield root


async def _seed_job(staging_path: str, drive_id: str = "D:") -> int:
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id=drive_id,
            volume_label="TEST_DISC",
            content_type=ContentType.TV,
            state=JobState.COMPLETED,
            staging_path=staging_path,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job.id


def _folder_with_video(path):
    path.mkdir(parents=True)
    (path / "title_t00.mkv").write_bytes(MKV_BYTES)
    return path


class TestStagingJobDelete:
    async def test_import_job_is_refused(self, client, staging_root):
        source = _folder_with_video(staging_root / "job_import")
        job_id = await _seed_job(str(source), drive_id="import")

        resp = await client.delete(f"/api/staging/job/{job_id}")

        assert resp.status_code == 400
        assert source.exists()

    async def test_path_outside_staging_root_is_refused(self, client, staging_root, tmp_path):
        library = _folder_with_video(tmp_path / "library" / "Show")
        job_id = await _seed_job(str(library))

        resp = await client.delete(f"/api/staging/job/{job_id}")

        assert resp.status_code == 400
        assert library.exists()

    async def test_staging_root_itself_is_refused(self, client, staging_root):
        (staging_root / "title_t00.mkv").write_bytes(MKV_BYTES)
        job_id = await _seed_job(str(staging_root))

        resp = await client.delete(f"/api/staging/job/{job_id}")

        assert resp.status_code == 400
        assert staging_root.exists()

    async def test_job_folder_inside_staging_root_is_deleted(self, client, staging_root):
        job_dir = _folder_with_video(staging_root / "job_1")
        job_id = await _seed_job(str(job_dir))

        resp = await client.delete(f"/api/staging/job/{job_id}")

        assert resp.status_code == 200
        assert resp.json()["deleted"] is True
        assert not job_dir.exists()


class TestStagingImportConfined:
    async def test_folder_outside_staging_root_is_refused(self, client, staging_root, tmp_path):
        library = _folder_with_video(tmp_path / "library" / "Show")
        spy = AsyncMock()
        with patch("app.services.job_manager.job_manager.create_job_from_staging", spy):
            resp = await client.post("/api/staging/import", json={"staging_path": str(library)})

        assert resp.status_code == 400
        spy.assert_not_awaited()

    async def test_staging_root_itself_is_refused(self, client, staging_root):
        (staging_root / "title_t00.mkv").write_bytes(MKV_BYTES)
        spy = AsyncMock()
        with patch("app.services.job_manager.job_manager.create_job_from_staging", spy):
            resp = await client.post(
                "/api/staging/import", json={"staging_path": str(staging_root)}
            )

        assert resp.status_code == 400
        spy.assert_not_awaited()

    async def test_dotdot_escape_is_refused(self, client, staging_root, tmp_path):
        _folder_with_video(tmp_path / "library")
        sneaky = staging_root / ".." / "library"
        spy = AsyncMock()
        with patch("app.services.job_manager.job_manager.create_job_from_staging", spy):
            resp = await client.post("/api/staging/import", json={"staging_path": str(sneaky)})

        assert resp.status_code == 400
        spy.assert_not_awaited()

    async def test_folder_inside_staging_root_is_accepted(self, client, staging_root):
        from app.services.import_guard import StagingJobResult

        job_dir = _folder_with_video(staging_root / "MY_DISC")
        with patch(
            "app.services.job_manager.job_manager.create_job_from_staging",
            new=AsyncMock(return_value=StagingJobResult(job_id=5)),
        ):
            resp = await client.post("/api/staging/import", json={"staging_path": str(job_dir)})

        assert resp.status_code == 200
        assert resp.json()["job_id"] == 5


class TestStoredAiKeyNotLent:
    @pytest.fixture
    async def ai_client(self):
        app.dependency_overrides[require_localhost_or_lan] = lambda: None
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            yield ac
        app.dependency_overrides.pop(require_localhost_or_lan, None)

    async def _post(self, ai_client, stored, body):
        spy = AsyncMock(return_value={"ok": True})
        with (
            patch("app.services.config_service.get_config", new=AsyncMock(return_value=stored)),
            patch("app.core.ai_client.complete_json", new=spy),
            patch(
                "app.api.validation._fetch_local_model_ids",
                new=AsyncMock(return_value=(["m"], None)),
            ),
        ):
            await ai_client.post("/api/validate/ai", json=body)
        return spy

    async def test_caller_base_url_does_not_get_the_saved_key(self, ai_client):
        stored = SimpleNamespace(
            ai_provider="lmstudio",
            ai_api_key="sk-saved",
            ai_model="m",
            ai_local_base_url="http://localhost:1234/v1",
        )
        spy = await self._post(
            ai_client,
            stored,
            {"provider": "lmstudio", "model": "m", "base_url": "http://evil.example/v1"},
        )
        sent = spy.await_args.kwargs
        assert sent["api_key"] == ""
        assert sent["base_url"] == "http://evil.example/v1"

    async def test_other_provider_does_not_get_the_saved_key(self, ai_client):
        stored = SimpleNamespace(
            ai_provider="anthropic", ai_api_key="sk-saved", ai_model="", ai_local_base_url=""
        )
        spy = await self._post(ai_client, stored, {"provider": "ollama", "model": "m"})
        assert spy.await_args.kwargs["api_key"] == ""

    async def test_unchanged_saved_settings_still_use_the_saved_key(self, ai_client):
        """The settings form's "test the saved key": blank key, same provider and URL."""
        stored = SimpleNamespace(
            ai_provider="lmstudio",
            ai_api_key="sk-saved",
            ai_model="m",
            ai_local_base_url="http://localhost:1234/v1",
        )
        spy = await self._post(
            ai_client,
            stored,
            {"provider": "lmstudio", "model": "m", "base_url": "http://localhost:1234/v1/"},
        )
        assert spy.await_args.kwargs["api_key"] == "sk-saved"

    async def test_remote_provider_blank_base_url_uses_the_saved_key(self, ai_client):
        stored = SimpleNamespace(
            ai_provider="openai", ai_api_key="sk-saved", ai_model="", ai_local_base_url=""
        )
        spy = await self._post(ai_client, stored, {"provider": "openai"})
        assert spy.await_args.kwargs["api_key"] == "sk-saved"


class TestToolPathValidation:
    @pytest.mark.parametrize(
        "field, value",
        [
            ("makemkv_path", "/usr/bin/makemkvcon"),
            ("makemkv_path", r"C:\Program Files (x86)\MakeMKV\makemkvcon64.exe"),
            ("makemkv_path", "C:/Program Files (x86)/MakeMKV/makemkvcon.exe"),
            ("ffmpeg_path", "/usr/lib/jellyfin-ffmpeg/ffmpeg"),
            ("ffmpeg_path", r"C:\ffmpeg\bin\ffmpeg.exe"),
            ("fpcalc_path", "/usr/bin/fpcalc"),
            ("fpcalc_path", r"C:\tools\fpcalc.exe"),
            ("makemkv_path", ""),
            ("ffmpeg_path", ""),
            ("fpcalc_path", None),
        ],
    )
    async def test_expected_names_and_blank_pass(self, field, value):
        result = await validate_config_update({field: value}, probe_paths=False)
        assert result[field] == value

    @pytest.mark.parametrize(
        "field, value",
        [
            ("makemkv_path", "/bin/sh"),
            ("makemkv_path", "/tmp/makemkvcon-evil.sh"),
            ("ffmpeg_path", r"C:\Windows\System32\cmd.exe"),
            ("ffmpeg_path", "/usr/bin/ffmpeg/"),
            ("fpcalc_path", "/usr/bin/python3"),
        ],
    )
    async def test_other_programs_are_rejected(self, field, value):
        with pytest.raises(HTTPException) as exc:
            await validate_config_update({field: value}, probe_paths=False)
        assert exc.value.status_code == 422
        assert field in exc.value.detail


def _guarded_app() -> Starlette:
    async def ok(request):
        return PlainTextResponse("ok")

    async def ws(websocket):
        await websocket.accept()
        await websocket.send_text("hi")
        await websocket.close()

    inner = Starlette(
        routes=[
            Route("/api/thing", ok, methods=["GET", "POST", "DELETE"]),
            Route("/other", ok, methods=["POST"]),
            WebSocketRoute("/ws", ws),
        ]
    )
    return CrossSiteGuardMiddleware(inner, allowed_origins=["http://localhost:5173"])


class TestCrossSiteGuard:
    @pytest.fixture
    def tc(self):
        return TestClient(_guarded_app(), base_url="https://rips.example.org")

    def test_headerless_post_is_allowed(self, tc):
        assert tc.post("/api/thing").status_code == 200

    def test_same_origin_post_is_allowed(self, tc):
        resp = tc.post(
            "/api/thing",
            headers={"Origin": "https://rips.example.org", "Sec-Fetch-Site": "same-origin"},
        )
        assert resp.status_code == 200

    def test_same_origin_by_origin_only_is_allowed(self, tc):
        resp = tc.post("/api/thing", headers={"Origin": "https://rips.example.org"})
        assert resp.status_code == 200

    def test_allow_listed_origin_through_dev_proxy_is_allowed(self, tc):
        resp = tc.post(
            "/api/thing",
            headers={"Origin": "http://localhost:5173", "Host": "127.0.0.1:8000"},
        )
        assert resp.status_code == 200

    def test_user_initiated_navigation_is_allowed(self, tc):
        assert tc.post("/api/thing", headers={"Sec-Fetch-Site": "none"}).status_code == 200

    @pytest.mark.parametrize("site", ["cross-site", "same-site"])
    def test_cross_site_post_is_refused(self, tc, site):
        resp = tc.post(
            "/api/thing", headers={"Origin": "https://evil.example", "Sec-Fetch-Site": site}
        )
        assert resp.status_code == 403
        assert resp.json()["detail"]

    def test_cross_origin_without_fetch_metadata_is_refused(self, tc):
        resp = tc.delete("/api/thing", headers={"Origin": "https://evil.example"})
        assert resp.status_code == 403

    def test_null_origin_is_refused(self, tc):
        assert tc.post("/api/thing", headers={"Origin": "null"}).status_code == 403

    def test_forwarded_host_is_not_trusted(self, tc):
        resp = tc.post(
            "/api/thing",
            headers={"Origin": "https://evil.example", "X-Forwarded-Host": "evil.example"},
        )
        assert resp.status_code == 403

    def test_cross_site_get_passes(self, tc):
        resp = tc.get(
            "/api/thing", headers={"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}
        )
        assert resp.status_code == 200

    def test_non_api_path_is_not_guarded(self, tc):
        resp = tc.post("/other", headers={"Sec-Fetch-Site": "cross-site"})
        assert resp.status_code == 200

    def test_websocket_without_origin_is_allowed(self, tc):
        with tc.websocket_connect("/ws") as ws:
            assert ws.receive_text() == "hi"

    def test_websocket_same_origin_is_allowed(self, tc):
        # websocket_connect ignores base_url, so give the host in the URL.
        url = "wss://rips.example.org/ws"
        with tc.websocket_connect(url, headers={"Origin": "https://rips.example.org"}) as ws:
            assert ws.receive_text() == "hi"

    def test_websocket_cross_origin_handshake_is_refused(self, tc):
        with pytest.raises(WebSocketDisconnect) as exc:
            url = "wss://rips.example.org/ws"
            with tc.websocket_connect(url, headers={"Origin": "https://evil.example"}):
                pass
        assert exc.value.code == 1008


class TestGuardIsInstalled:
    async def test_main_app_refuses_cross_site_post(self, client):
        resp = await client.post(
            "/api/staging/import",
            json={"staging_path": "/x"},
            headers={"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"},
        )
        assert resp.status_code == 403
