"""Jellyfin handoff: settings, the Test button's stored-key rule, the scan after
an add, and the "Play in Jellyfin" lookup. Every HTTP call is scripted with
httpx.MockTransport; nothing reaches a real server."""

import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
from httpx import ASGITransport, AsyncClient, MockTransport, Response

from app.api.routes import require_localhost_or_lan
from app.main import app
from app.models.app_config import AppConfig
from app.models.disc_job import ContentType, DiscJob, JobState
from app.services import jellyfin_service as jf
from app.services.config_service import get_config, update_config
from tests.unit.conftest import _unit_session_factory

KEY = "0123456789abcdef0123456789abcdef"
URL = "http://jellyfin.video.svc.cluster.local:8096"


@pytest.fixture
async def client():
    app.dependency_overrides[require_localhost_or_lan] = lambda: None
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.pop(require_localhost_or_lan, None)


@pytest.fixture(autouse=True)
def _fresh_cache():
    jf.clear_lookup_cache()
    yield
    jf.clear_lookup_cache()
    jf._scheduler.cancel()


async def _seed(tmp_path, **fields) -> None:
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


def _scripted(handler, calls: list):
    """An AsyncClient factory whose requests go to ``handler``, recorded in ``calls``."""

    def record(request: httpx.Request) -> Response:
        calls.append(request)
        return handler(request)

    return lambda: httpx.AsyncClient(transport=MockTransport(record))


# --------------------------------------------------------------------------
# Settings
# --------------------------------------------------------------------------


class TestSettings:
    async def test_defaults_leave_the_feature_off(self, client, tmp_path):
        await _seed(tmp_path)
        body = (await client.get("/api/config")).json()
        assert body["jellyfin_url"] == ""
        assert body["jellyfin_api_key"] == ""
        assert body["jellyfin_public_url"] == ""
        assert body["jellyfin_scan_after_add"] is False
        assert body["jellyfin_configured"] is False

    async def test_key_is_masked_on_read(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        resp = await client.get("/api/config")
        body = resp.json()
        assert body["jellyfin_api_key"] == "***"
        assert body["jellyfin_configured"] is True
        assert KEY not in resp.text

    async def test_masked_or_blank_value_sent_back_keeps_the_key(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_api_key=KEY)
        for sent in ("***", "", "   "):
            resp = await client.put("/api/config", json={"jellyfin_api_key": sent})
            assert resp.status_code == 200
            assert (await get_config()).jellyfin_api_key == KEY

    async def test_new_key_replaces_the_old_one(self, tmp_path):
        await _seed(tmp_path, jellyfin_api_key=KEY)
        await update_config(jellyfin_api_key="new-key")
        assert (await get_config()).jellyfin_api_key == "new-key"

    async def test_server_address_is_validated_and_tidied(self, client, tmp_path):
        await _seed(tmp_path)
        resp = await client.put("/api/config", json={"jellyfin_url": URL + "/"})
        assert resp.status_code == 200
        assert (await get_config()).jellyfin_url == URL
        for bad in ("ftp://jellyfin", "http://user:pw@jellyfin:8096", "http://jf:8096/?x=1"):
            resp = await client.put("/api/config", json={"jellyfin_url": bad})
            assert resp.status_code == 422, bad

    async def test_link_address_is_validated(self, client, tmp_path):
        await _seed(tmp_path)
        ok = await client.put(
            "/api/config", json={"jellyfin_public_url": "https://jellyfin.example.com/"}
        )
        assert ok.status_code == 200
        assert (await get_config()).jellyfin_public_url == "https://jellyfin.example.com"
        bad = await client.put("/api/config", json={"jellyfin_public_url": "javascript:alert(1)"})
        assert bad.status_code == 422

    def test_key_is_a_secret_everywhere(self):
        from app.services.config_service import SECRET_FIELDS
        from app.services.config_transfer import REVIEW_FIELDS

        assert "jellyfin_api_key" in SECRET_FIELDS
        assert "jellyfin_url" in REVIEW_FIELDS


# --------------------------------------------------------------------------
# The Test button
# --------------------------------------------------------------------------


def _info_ok(request: httpx.Request) -> Response:
    return Response(200, json={"ServerName": "Media", "Version": "10.11.5", "Id": "srv1"})


class TestValidateJellyfin:
    async def test_saved_key_goes_to_the_saved_address(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_info_ok, calls)):
            resp = await client.post("/api/validate/jellyfin", json={})
        body = resp.json()
        assert body == {
            "valid": True,
            "error": None,
            "version": "Media, Jellyfin 10.11.5",
            "path": None,
        }
        assert len(calls) == 1
        assert str(calls[0].url) == URL + "/System/Info"
        assert calls[0].headers["Authorization"] == f'MediaBrowser Token="{KEY}"'

    async def test_saved_key_goes_to_the_saved_address_typed_again(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_info_ok, calls)):
            resp = await client.post("/api/validate/jellyfin", json={"url": URL + "/"})
        assert resp.json()["valid"] is True
        assert calls[0].headers["Authorization"] == f'MediaBrowser Token="{KEY}"'

    async def test_saved_key_is_never_sent_to_a_typed_address(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_info_ok, calls)):
            resp = await client.post(
                "/api/validate/jellyfin", json={"url": "http://evil.example:8096"}
            )
        body = resp.json()
        assert body["valid"] is False
        assert "saved key is only sent to the saved address" in body["error"]
        assert calls == []

    async def test_typed_address_gets_the_typed_key(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_info_ok, calls)):
            resp = await client.post(
                "/api/validate/jellyfin", json={"url": "http://other:8096", "api_key": "typed"}
            )
        assert resp.json()["valid"] is True
        assert str(calls[0].url) == "http://other:8096/System/Info"
        assert calls[0].headers["Authorization"] == 'MediaBrowser Token="typed"'

    async def test_typed_key_goes_to_the_saved_address(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_info_ok, calls)):
            await client.post("/api/validate/jellyfin", json={"api_key": "typed"})
        assert str(calls[0].url) == URL + "/System/Info"
        assert calls[0].headers["Authorization"] == 'MediaBrowser Token="typed"'

    async def test_nothing_saved(self, client, tmp_path):
        await _seed(tmp_path)
        resp = await client.post("/api/validate/jellyfin", json={})
        assert resp.json()["valid"] is False
        assert "address" in resp.json()["error"]

    async def test_rejected_key(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        with patch.object(jf, "_http_client", _scripted(lambda r: Response(401), [])):
            resp = await client.post("/api/validate/jellyfin", json={})
        assert resp.json() == {
            "valid": False,
            "error": "Jellyfin rejected the API key",
            "version": None,
            "path": None,
        }

    async def test_unreachable_never_500s_and_never_echoes_the_key(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)

        def down(request):
            raise httpx.ConnectError("refused", request=request)

        with patch.object(jf, "_http_client", _scripted(down, [])):
            resp = await client.post("/api/validate/jellyfin", json={})
        assert resp.status_code == 200
        assert resp.json()["valid"] is False
        assert KEY not in resp.text

    async def test_not_jellyfin(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        with patch.object(
            jf, "_http_client", _scripted(lambda r: Response(200, text="<html>"), [])
        ):
            resp = await client.post("/api/validate/jellyfin", json={})
        assert resp.json()["error"] == "That address answered, but not as Jellyfin"

    async def test_stored_key_rule_helper(self):
        from app.api.validation import _may_use_stored_jellyfin_key

        cfg = SimpleNamespace(jellyfin_url=URL)
        assert _may_use_stored_jellyfin_key(cfg, "")
        assert _may_use_stored_jellyfin_key(cfg, URL + "/")
        assert not _may_use_stored_jellyfin_key(cfg, "http://elsewhere:8096")
        assert not _may_use_stored_jellyfin_key(SimpleNamespace(jellyfin_url=""), "")


# --------------------------------------------------------------------------
# Scan after an add
# --------------------------------------------------------------------------


def _cfg(**over):
    base = {
        "jellyfin_url": URL,
        "jellyfin_api_key": KEY,
        "jellyfin_public_url": "",
        "jellyfin_scan_after_add": True,
    }
    return SimpleNamespace(**{**base, **over})


class TestScanScheduler:
    def test_several_requests_fire_once(self):
        fired = threading.Event()
        count = []

        def fire():
            count.append(1)
            fired.set()

        s = jf.ScanScheduler(fire, quiet=0.1, max_wait=5.0)
        for _ in range(5):
            s.request()
        assert fired.wait(2.0)
        time.sleep(0.3)
        assert count == [1]
        assert not s.pending

    def test_max_wait_caps_a_steady_stream(self):
        fired = threading.Event()
        s = jf.ScanScheduler(fired.set, quiet=0.5, max_wait=0.2)
        start = time.monotonic()
        s.request()
        time.sleep(0.1)
        s.request()  # would push it to 0.6s without the cap
        assert fired.wait(2.0)
        assert time.monotonic() - start < 0.5

    def test_a_failing_fire_never_raises(self):
        done = threading.Event()

        def boom():
            done.set()
            raise RuntimeError("jellyfin exploded")

        s = jf.ScanScheduler(boom, quiet=0.01, max_wait=1.0)
        s.request()
        assert done.wait(2.0)
        time.sleep(0.05)
        assert not s.pending


class TestLibraryChanged:
    def test_off_when_switched_off_or_not_configured(self):
        for cfg in (
            _cfg(jellyfin_scan_after_add=False),
            _cfg(jellyfin_url=""),
            _cfg(jellyfin_api_key=""),
            _cfg(jellyfin_scan_after_add=None),
        ):
            with (
                patch("app.services.config_service.get_config_sync", return_value=cfg),
                patch.object(jf._scheduler, "request") as req,
            ):
                jf.library_changed()
            req.assert_not_called()

    def test_a_mock_config_reads_as_off(self):
        from unittest.mock import MagicMock

        with (
            patch("app.services.config_service.get_config_sync", return_value=MagicMock()),
            patch.object(jf._scheduler, "request") as req,
        ):
            jf.library_changed()
        req.assert_not_called()

    def test_schedules_when_on(self):
        with (
            patch("app.services.config_service.get_config_sync", return_value=_cfg()),
            patch.object(jf._scheduler, "request") as req,
        ):
            jf.library_changed()
        req.assert_called_once()

    def test_never_raises(self):
        with patch(
            "app.services.config_service.get_config_sync", side_effect=RuntimeError("db locked")
        ):
            jf.library_changed()  # no exception

    def test_organizer_success_reports_the_add(self, tmp_path):
        from app.core import organizer

        src = tmp_path / "staging" / "t00.mkv"
        src.parent.mkdir()
        src.write_bytes(b"x")
        cfg = SimpleNamespace(
            library_tv_path=str(tmp_path / "tv"),
            naming_tv_show_format="{show}",
            naming_season_format="Season {season:02d}",
            naming_episode_format="{show} - S{season:02d}E{episode:02d}",
            episode_ordering_preference="aired",
        )
        with (
            patch("app.services.config_service.get_config_sync", return_value=cfg),
            patch("app.services.jellyfin_service.library_changed") as changed,
        ):
            result = organizer.organize_tv_episode(
                src, "Show", "S01E01", library_path=tmp_path / "tv"
            )
        assert result["success"] is True, result
        changed.assert_called_once()

    def test_organizer_failure_does_not_report(self, tmp_path):
        from app.core import organizer

        with patch("app.services.jellyfin_service.library_changed") as changed:
            result = organizer.organize_tv_episode(
                tmp_path / "nope.mkv", "Show", "bad-code", library_path=tmp_path / "tv"
            )
        assert result["success"] is False
        changed.assert_not_called()

    def test_hand_off_errors_never_fail_the_add(self):
        from app.core import organizer

        with patch("app.services.jellyfin_service.library_changed", side_effect=RuntimeError("x")):
            organizer._library_changed()  # no exception


class TestRequestScanNow:
    def _run(self, handler, cfg):
        calls: list = []

        def record(request):
            calls.append(request)
            return handler(request)

        with (
            patch("app.services.config_service.get_config_sync", return_value=cfg),
            patch.object(
                jf, "_sync_http_client", lambda: httpx.Client(transport=MockTransport(record))
            ),
        ):
            ok = jf.request_scan_now()
        return ok, calls

    def test_posts_library_refresh_with_the_key(self):
        ok, calls = self._run(lambda r: Response(204), _cfg())
        assert ok is True
        assert len(calls) == 1
        assert calls[0].method == "POST"
        assert str(calls[0].url) == URL + "/Library/Refresh"
        assert calls[0].headers["Authorization"] == f'MediaBrowser Token="{KEY}"'

    def test_down_is_one_line_no_raise_no_retry(self, caplog):
        def down(request):
            raise httpx.ConnectError("refused", request=request)

        with caplog.at_level("WARNING", logger="app.services.jellyfin_service"):
            ok, calls = self._run(down, _cfg())
        assert ok is False
        assert len(calls) == 1
        lines = [r for r in caplog.records if r.name == "app.services.jellyfin_service"]
        assert len(lines) == 1
        assert KEY not in caplog.text

    def test_error_status(self):
        ok, _ = self._run(lambda r: Response(401), _cfg())
        assert ok is False

    def test_switched_off_since_it_was_scheduled(self):
        ok, calls = self._run(lambda r: Response(204), _cfg(jellyfin_scan_after_add=False))
        assert ok is False
        assert calls == []


# --------------------------------------------------------------------------
# "Play in Jellyfin"
# --------------------------------------------------------------------------


def _items_handler(items_by_search: dict[str | None, list]):
    def handler(request: httpx.Request) -> Response:
        if request.url.path == "/Items":
            term = request.url.params.get("SearchTerm")
            return Response(
                200, json={"Items": items_by_search.get(term, []), "TotalRecordCount": 0}
            )
        if request.url.path == "/System/Info":
            return Response(200, json={"Id": "srv-from-info", "Version": "10.11.5"})
        return Response(404)

    return handler


class TestFindItem:
    async def test_found_by_title_and_tmdb_id(self):
        calls: list = []
        items = {
            "Heat": [
                {"Id": "wrong", "ServerId": "s", "ProviderIds": {"Tmdb": "999"}},
                {
                    "Id": "abc",
                    "ServerId": "srv1",
                    "ProviderIds": {"Tmdb": "949", "Imdb": "tt0113277"},
                },
            ]
        }
        with patch.object(jf, "_http_client", _scripted(_items_handler(items), calls)):
            link = await jf.find_item(
                _cfg(jellyfin_public_url="https://jellyfin.example.com"), "movie", 949, "Heat"
            )
        assert link is not None
        assert link.url == "https://jellyfin.example.com/web/#/details?id=abc&serverId=srv1"
        params = calls[0].url.params
        assert params["IncludeItemTypes"] == "Movie"
        assert params["Recursive"] == "true"
        assert params["Fields"] == "ProviderIds"
        assert calls[0].headers["Authorization"] == f'MediaBrowser Token="{KEY}"'
        assert str(calls[0].url).startswith(URL + "/Items?")

    async def test_series_falls_back_to_every_item_with_a_tmdb_id(self):
        calls: list = []
        items = {None: [{"Id": "show1", "ProviderIds": {"tmdb": "1396"}}]}
        with patch.object(jf, "_http_client", _scripted(_items_handler(items), calls)):
            link = await jf.find_item(_cfg(), "tv", 1396, "Breaking Bad (2008)")
        assert link is not None
        # No ServerId on the item: taken from /System/Info. Links use the server address.
        assert link.url == f"{URL}/web/#/details?id=show1&serverId=srv-from-info"
        assert calls[0].url.params["IncludeItemTypes"] == "Series"
        assert calls[1].url.params["HasTmdbId"] == "true"

    async def test_not_scanned_yet_is_none_and_cached_briefly(self):
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_items_handler({}), calls)):
            assert await jf.find_item(_cfg(), "movie", 1, "New Film") is None
            n = len(calls)
            assert await jf.find_item(_cfg(), "movie", 1, "New Film") is None
        assert len(calls) == n  # second answer from the cache

    async def test_jellyfin_down_is_none(self):
        def down(request):
            raise httpx.ConnectError("refused", request=request)

        with patch.object(jf, "_http_client", _scripted(down, [])):
            assert await jf.find_item(_cfg(), "movie", 1, "X") is None

    async def test_not_configured_or_unknown_kind_makes_no_call(self):
        calls: list = []
        with patch.object(jf, "_http_client", _scripted(_items_handler({}), calls)):
            assert await jf.find_item(_cfg(jellyfin_api_key=""), "movie", 1, "X") is None
            assert await jf.find_item(_cfg(), "unknown", 1, "X") is None
            assert await jf.find_item(_cfg(), "movie", None, "X") is None
        assert calls == []


class TestJobLinkEndpoint:
    async def _job(self, **fields) -> int:
        async with _unit_session_factory() as session:
            job = DiscJob(drive_id="E:", volume_label="HEAT", state=JobState.COMPLETED, **fields)
            session.add(job)
            await session.commit()
            await session.refresh(job)
            return job.id

    async def test_not_configured(self, client, tmp_path):
        await _seed(tmp_path)
        job_id = await self._job(content_type=ContentType.MOVIE, tmdb_id=949, tmdb_name="Heat")
        resp = await client.get(f"/api/jobs/{job_id}/jellyfin")
        assert resp.json() == {"configured": False, "found": False, "url": None}

    async def test_found(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        job_id = await self._job(content_type=ContentType.MOVIE, tmdb_id=949, tmdb_name="Heat")
        items = {"Heat": [{"Id": "abc", "ServerId": "srv1", "ProviderIds": {"Tmdb": "949"}}]}
        with patch.object(jf, "_http_client", _scripted(_items_handler(items), [])):
            resp = await client.get(f"/api/jobs/{job_id}/jellyfin")
        assert resp.json() == {
            "configured": True,
            "found": True,
            "url": f"{URL}/web/#/details?id=abc&serverId=srv1",
        }
        assert KEY not in resp.text

    async def test_not_in_jellyfin_yet(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        job_id = await self._job(
            content_type=ContentType.TV, tmdb_id=1396, tmdb_name="Breaking Bad"
        )
        with patch.object(jf, "_http_client", _scripted(_items_handler({}), [])):
            resp = await client.get(f"/api/jobs/{job_id}/jellyfin")
        assert resp.json() == {"configured": True, "found": False, "url": None}
