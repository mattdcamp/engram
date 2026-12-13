"""The /api/art endpoints against a temp-dir library, every HTTP request stubbed."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from app.core import art_sources, library_art
from app.database import get_session
from app.main import app
from app.models import DiscJob
from app.models.disc_job import ContentType, DiscTitle, JobState, TitleState
from app.services import art_service
from tests.unit.art_fixtures import (
    MOVIE,
    MOVIE_FILE,
    SEQUEL,
    SHOW,
    jpeg_bytes,
    make_library,
    png_bytes,
)
from tests.unit.conftest import _unit_session_factory

MATRIX_DETAILS = {
    "id": 603,
    "title": "The Matrix",
    "original_language": "en",
    "belongs_to_collection": {"id": 2344, "name": "The Matrix Collection", "poster_path": "/c.jpg"},
}
RELOADED_DETAILS = {
    "id": 604,
    "original_language": "en",
    "belongs_to_collection": {"id": 2344, "name": "The Matrix Collection"},
}
COLLECTION = {
    "id": 2344,
    "name": "The Matrix Collection",
    "poster_path": "/c.jpg",
    "parts": [
        {"id": 603, "title": "The Matrix", "release_date": "1999-03-30", "poster_path": "/m1.jpg"},
        {"id": 604, "title": "The Matrix Reloaded", "release_date": "2003-05-15"},
        {"id": 605, "title": "The Matrix Revolutions", "release_date": "2003-11-05"},
    ],
}
IMAGES = {
    "posters": [{"file_path": "/poster1.jpg", "iso_639_1": "en", "width": 2000, "height": 3000}],
    "backdrops": [{"file_path": "/back1.jpg", "iso_639_1": None, "width": 3840, "height": 2160}],
    "logos": [{"file_path": "/logo1.png", "iso_639_1": "en", "width": 800, "height": 300}],
}


@pytest.fixture
def http(monkeypatch):
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        host, path = request.url.host, request.url.path
        if host == "api.themoviedb.org":
            routes = {
                "/3/movie/603": MATRIX_DETAILS,
                "/3/movie/604": RELOADED_DETAILS,
                "/3/collection/2344": COLLECTION,
                "/3/movie/603/images": IMAGES,
                "/3/tv/3452": {"id": 3452, "original_language": "en"},
                "/3/tv/3452/images": {"posters": [], "backdrops": [], "logos": []},
                "/3/tv/3452/season/1/images": {"posters": []},
                "/3/tv/3452/season/2/images": {"posters": []},
            }
            if path in routes:
                return httpx.Response(200, json=routes[path])
            return httpx.Response(404)
        if host == "image.tmdb.org":
            if path.endswith(".png"):
                return httpx.Response(200, content=png_bytes())
            return httpx.Response(200, content=jpeg_bytes())
        raise AssertionError(f"unexpected request {request.url}")

    monkeypatch.setattr(art_sources, "_transport", httpx.MockTransport(handler))
    monkeypatch.setattr(art_sources, "_resolve", lambda host: ["93.184.216.34"])
    return seen


@pytest.fixture
def lib(tmp_path, http):
    library_art.library_index.invalidate()
    movies, tv = make_library(tmp_path)
    config = SimpleNamespace(
        library_movies_path=str(movies),
        library_tv_path=str(tv),
        tmdb_api_key="t" * 50,
        fanart_api_key="",
        art_write_collection_on_add=False,
        art_fetch_on_add=False,
    )
    with patch("app.services.config_service.get_config", new=AsyncMock(return_value=config)):
        yield SimpleNamespace(movies=movies, tv=tv, config=config, http=http)
    library_art.library_index.invalidate()


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


def _item_url(kind: str, folder: str) -> str:
    from urllib.parse import quote

    return f"/api/art/items/{kind}/{quote(folder, safe='')}"


class TestListing:
    async def test_lists_items_with_art_state(self, client, lib):
        (lib.movies / MOVIE / "poster.jpg").write_bytes(jpeg_bytes())
        resp = await client.get("/api/art/items")
        assert resp.status_code == 200
        body = resp.json()
        assert body["sources"] == ["tmdb"]
        by = {(i["kind"], i["folder"]): i for i in body["items"]}
        matrix = by[("movie", MOVIE)]
        assert matrix["tmdb_id"] == 603
        assert matrix["art"]["poster"] is True and matrix["art"]["logo"] is False
        assert matrix["poster_url"].startswith(_item_url("movie", MOVIE) + "/file/poster?v=")
        assert matrix["collection"] is None  # listing reads the cache only
        assert matrix["collection_state"] == "none"
        show = by[("show", SHOW)]
        assert [s["number"] for s in show["seasons"]] == [1, 2]
        assert lib.http == []  # no TMDB calls for the listing

    async def test_folder_without_id_gets_it_from_jobs(self, client, lib):
        async with _unit_session_factory() as session:
            job = DiscJob(
                drive_id="D:",
                volume_label="UNNAMED",
                content_type=ContentType.MOVIE,
                state=JobState.COMPLETED,
                tmdb_id=777,
            )
            session.add(job)
            await session.commit()
            await session.refresh(job)
            session.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=0,
                    duration_seconds=6000,
                    state=TitleState.COMPLETED,
                    organized_to=str(
                        lib.movies / "Unnamed Movie (2001)" / "Unnamed Movie (2001).mkv"
                    ),
                )
            )
            await session.commit()
            job_id = job.id
        body = (await client.get("/api/art/items")).json()
        unnamed = next(i for i in body["items"] if i["folder"] == "Unnamed Movie (2001)")
        assert unnamed["tmdb_id"] == 777
        target = await client.get(f"/api/art/for-job/{job_id}")
        assert target.json() == {"kind": "movie", "folder": "Unnamed Movie (2001)"}


class TestItem:
    async def test_detail_has_slots_current_and_candidates(self, client, lib):
        (lib.movies / MOVIE / "logo.png").write_bytes(png_bytes())
        resp = await client.get(_item_url("movie", MOVIE))
        assert resp.status_code == 200
        body = resp.json()
        assert [s["key"] for s in body["slots"]] == [
            "poster",
            "backdrop",
            "logo",
            "banner",
            "thumb",
            "clearart",
            "disc",
        ]
        assert [c["slot"] for c in body["current"]] == ["logo"]
        assert {(c["slot"], c["url"]) for c in body["candidates"]} == {
            ("poster", "https://image.tmdb.org/t/p/original/poster1.jpg"),
            ("backdrop", "https://image.tmdb.org/t/p/original/back1.jpg"),
            ("logo", "https://image.tmdb.org/t/p/original/logo1.png"),
        }
        assert body["item"]["collection"] == {"id": 2344, "name": "The Matrix Collection"}
        assert body["sources"] == [{"key": "tmdb", "label": "TMDB", "ok": True, "count": 3}]

    async def test_show_has_season_slot_no_disc(self, client, lib):
        body = (await client.get(_item_url("show", SHOW))).json()
        keys = [s["key"] for s in body["slots"]]
        assert "disc" not in keys and keys[-1] == "season"

    async def test_unknown_folder_404(self, client, lib):
        assert (await client.get(_item_url("movie", "Nope (1990)"))).status_code == 404

    @pytest.mark.parametrize("folder", ["%2E%2E", "..%2F..%2Fetc", "a%2Fb"])
    async def test_escape_refused(self, client, lib, folder):
        resp = await client.get(f"/api/art/items/movie/{folder}")
        assert resp.status_code in (400, 404)
        resp = await client.delete(f"/api/art/items/movie/{folder}/slots/poster")
        assert resp.status_code in (400, 404, 405)


class TestSetAndClear:
    async def test_set_from_candidate(self, client, lib):
        resp = await client.put(
            _item_url("movie", MOVIE) + "/slots/poster",
            json={"source": "tmdb", "url": "https://image.tmdb.org/t/p/original/poster1.jpg"},
        )
        assert resp.status_code == 200, resp.text
        assert resp.json() == {"path": f"{MOVIE}/poster.jpg", "width": 500, "height": 750}
        assert library_art.inspect_image((lib.movies / MOVIE / "poster.jpg").read_bytes())
        served = await client.get(_item_url("movie", MOVIE) + "/file/poster")
        assert served.status_code == 200 and served.headers["content-type"] == "image/jpeg"

    async def test_candidate_url_must_belong_to_source(self, client, lib):
        resp = await client.put(
            _item_url("movie", MOVIE) + "/slots/poster",
            json={"source": "tmdb", "url": "https://evil.example.com/poster1.jpg"},
        )
        assert resp.status_code == 400
        resp = await client.put(
            _item_url("movie", MOVIE) + "/slots/poster",
            json={"source": "fanart", "url": "https://assets.fanart.tv/fanart/x.jpg"},
        )
        assert resp.status_code == 400  # fanart.tv isn't set up
        assert not (lib.movies / MOVIE / "poster.jpg").exists()

    async def test_pasted_link_ssrf_refused(self, client, lib, monkeypatch):
        monkeypatch.setattr(art_sources, "_resolve", lambda host: ["10.1.2.3"])
        for url in ("http://nas.example.com/p.jpg", "file:///etc/passwd", "http://127.0.0.1/p.jpg"):
            resp = await client.put(_item_url("movie", MOVIE) + "/slots/poster", json={"url": url})
            assert resp.status_code == 400, url
        assert not any("nas.example.com" in u for u in lib.http)

    async def test_season_poster(self, client, lib):
        resp = await client.put(
            _item_url("show", SHOW) + "/slots/season",
            json={"url": "https://image.tmdb.org/t/p/original/s.jpg", "season": 2},
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["path"] == f"{SHOW}/Season 02/poster.jpg"
        resp = await client.put(
            _item_url("show", SHOW) + "/slots/season",
            json={"url": "https://image.tmdb.org/t/p/original/s.jpg", "season": 9},
        )
        assert resp.status_code == 404

    async def test_disc_not_for_shows(self, client, lib):
        resp = await client.put(
            _item_url("show", SHOW) + "/slots/disc",
            json={"url": "https://image.tmdb.org/t/p/original/s.png"},
        )
        assert resp.status_code == 400

    async def test_upload(self, client, lib):
        url = _item_url("movie", MOVIE) + "/slots/logo/upload"
        resp = await client.put(url, content=png_bytes(), headers={"content-type": "image/png"})
        assert resp.status_code == 200, resp.text
        assert resp.json()["path"] == f"{MOVIE}/logo.png"

    @pytest.mark.parametrize(
        ("content", "ctype", "status"),
        [
            (b"<svg/>", "image/svg+xml", 415),
            (b"GIF89a....", "image/png", 400),
            (jpeg_bytes(), "image/png", 415),  # says PNG, is JPEG
            (b"not an image", "image/jpeg", 400),
        ],
    )
    async def test_upload_refused(self, client, lib, content, ctype, status):
        url = _item_url("movie", MOVIE) + "/slots/poster/upload"
        resp = await client.put(url, content=content, headers={"content-type": ctype})
        assert resp.status_code == status
        assert library_art.current_file(lib.movies / MOVIE, "poster") is None

    async def test_upload_too_big(self, client, lib, monkeypatch):
        monkeypatch.setattr(library_art, "MAX_IMAGE_BYTES", 1000)
        url = _item_url("movie", MOVIE) + "/slots/poster/upload"
        resp = await client.put(
            url, content=b"\xff\xd8\xff" + b"\x00" * 2000, headers={"content-type": "image/jpeg"}
        )
        assert resp.status_code == 413

    async def test_clear_deletes_only_slot_files(self, client, lib):
        folder = lib.movies / MOVIE
        (folder / "poster.jpg").write_bytes(jpeg_bytes())
        (folder / "poster.txt").write_bytes(b"keep")
        resp = await client.delete(_item_url("movie", MOVIE) + "/slots/poster")
        assert resp.json() == {"removed": [f"{MOVIE}/poster.jpg"]}
        assert (folder / "poster.txt").exists()
        assert (folder / MOVIE_FILE).exists()
        assert (await client.get(_item_url("movie", MOVIE) + "/file/poster")).status_code == 404


class TestCollections:
    async def test_list_write_remove(self, client, lib):
        resp = await client.get("/api/art/collections")
        assert resp.status_code == 200
        body = resp.json()
        assert body["unidentified"] == 1  # the folder named without an id
        assert body["tmdb"] is True
        (col,) = body["collections"]
        assert col["name"] == "The Matrix Collection" and col["in_library"] == 2
        assert [(p["tmdb_id"], p["folder"], p["state"]) for p in col["parts"]] == [
            (603, MOVIE, "none"),
            (604, SEQUEL, "none"),
            (605, None, "missing"),
        ]

        resp = await client.put("/api/art/collections/2344")
        assert resp.status_code == 200
        assert sorted(resp.json()["written"]) == sorted(
            [f"{MOVIE}/{MOVIE_FILE[:-4]}.nfo", f"{SEQUEL}/{SEQUEL}.nfo"]
        )
        nfo = (lib.movies / MOVIE / f"{MOVIE_FILE[:-4]}.nfo").read_text(encoding="utf-8")
        assert (
            '<set tmdbcolid="2344">' in nfo and '<uniqueid type="tmdb" default="true">603<' in nfo
        )

        col = (await client.get("/api/art/collections")).json()["collections"][0]
        assert col["written"] == 2

        resp = await client.delete("/api/art/collections/2344")
        assert len(resp.json()["removed"]) == 2
        assert not (lib.movies / MOVIE / f"{MOVIE_FILE[:-4]}.nfo").exists()

    async def test_foreign_nfo_reported_not_overwritten(self, client, lib):
        foreign = lib.movies / SEQUEL / f"{SEQUEL}.nfo"
        foreign.write_text("<movie><title>Mine</title></movie>", encoding="utf-8")
        resp = await client.put("/api/art/collections/2344")
        body = resp.json()
        assert body["written"] == [f"{MOVIE}/{MOVIE_FILE[:-4]}.nfo"]
        assert len(body["refused"]) == 1 and "wasn't written by Engram" in body["refused"][0]
        assert foreign.read_text(encoding="utf-8") == "<movie><title>Mine</title></movie>"
        resp = await client.put(_item_url("movie", SEQUEL) + "/collection")
        assert resp.status_code == 409

    async def test_one_movie(self, client, lib):
        resp = await client.put(_item_url("movie", MOVIE) + "/collection")
        assert resp.status_code == 200 and len(resp.json()["written"]) == 1
        resp = await client.delete(_item_url("movie", MOVIE) + "/collection")
        assert len(resp.json()["removed"]) == 1

    async def test_unknown_collection(self, client, lib):
        assert (await client.put("/api/art/collections/1")).status_code == 404


class TestAddHook:
    async def test_schedule_never_raises_and_logs_once(self, monkeypatch):
        messages: list[str] = []
        from loguru import logger

        handle = logger.add(messages.append, level="WARNING")

        async def boom(job_id):
            raise RuntimeError("TMDB down")

        monkeypatch.setattr(art_service, "on_added", boom)
        try:
            art_service.schedule_on_added(42)  # returns at once
            await __import__("asyncio").gather(*art_service._background)
        finally:
            logger.remove(handle)
        assert len(messages) == 1 and "Job 42" in messages[0]

    async def test_schedule_outside_loop_never_raises(self):
        # No running loop in a worker thread: create_task fails, and is swallowed.
        import asyncio

        await asyncio.to_thread(art_service.schedule_on_added, 7)

    async def test_off_by_default_does_nothing(self, lib, monkeypatch):
        called = []
        monkeypatch.setattr(art_service, "_apply_on_added", lambda *a: called.append(a))
        await art_service.on_added(1)
        assert called == []

    def test_apply_writes_collection_and_missing_art_only(self, lib):
        (lib.movies / MOVIE / "poster.png").write_bytes(png_bytes())
        art_service._apply_on_added(lib.config, "movie", MOVIE, 603, True, True)
        folder = lib.movies / MOVIE
        assert (folder / f"{MOVIE_FILE[:-4]}.nfo").exists()
        assert (folder / "poster.png").read_bytes() == png_bytes()  # kept, not replaced
        assert (folder / "fanart.jpg").exists() and (folder / "logo.png").exists()


async def test_fanart_check_uses_saved_key(client, lib, monkeypatch):
    seen = []
    monkeypatch.setattr(
        art_sources,
        "check_fanart_key",
        lambda key: (seen.append(key), (False, "fanart.tv refused the key."))[1],
    )
    lib.config.fanart_api_key = "saved"
    resp = await client.post("/api/art/validate-fanart", json={"api_key": ""})
    assert resp.json() == {"valid": False, "error": "fanart.tv refused the key."}
    assert seen == ["saved"]


async def test_fanart_key_stored_like_other_secrets(tmp_path):
    """Masked on read; a blank or the mask sent back leaves the stored key alone."""
    from app.api.routes import get_config as get_config_route
    from app.models.app_config import AppConfig
    from app.services import config_service

    paths = {
        name: str(tmp_path / name)
        for name in (
            "staging_path",
            "library_movies_path",
            "library_tv_path",
            "subtitles_cache_path",
        )
    }
    async with _unit_session_factory() as session:
        session.add(AppConfig(fanart_api_key="real-key", **paths))
        await session.commit()
    assert (await get_config_route()).fanart_api_key == "***"
    await config_service.update_config(fanart_api_key="***")
    await config_service.update_config(fanart_api_key="  ")
    assert (await config_service.get_config()).fanart_api_key == "real-key"
    await config_service.update_config(fanart_api_key="new-key", art_fetch_on_add=True)
    stored = await config_service.get_config()
    assert stored.fanart_api_key == "new-key" and stored.art_fetch_on_add is True
    assert stored.art_write_collection_on_add is False


class TestCrossSite:
    """CrossSiteGuardMiddleware covers the art routes: no per-route guard, like the
    other v2 routes that change the library (History edits, notes)."""

    @pytest.mark.parametrize(
        "headers",
        [
            {"sec-fetch-site": "cross-site"},
            {"sec-fetch-site": "same-site"},
            {"origin": "https://evil.example"},  # an older browser: no Sec-Fetch-Site
        ],
    )
    @pytest.mark.parametrize("method", ["PUT", "POST"])
    async def test_upload_and_link_refused_cross_site(self, client, lib, headers, method):
        base = _item_url("movie", MOVIE) + "/slots/poster"
        upload = await client.request(
            method,
            base + "/upload",
            content=jpeg_bytes(),
            headers={"content-type": "image/jpeg", **headers},
        )
        assert upload.status_code == 403
        # A plain HTML form can only send these content types.
        form = await client.request(
            method,
            base,
            content=b"url=https%3A%2F%2Fimage.tmdb.org%2Ft%2Fp%2Foriginal%2Fp.jpg",
            headers={"content-type": "application/x-www-form-urlencoded", **headers},
        )
        assert form.status_code == 403
        assert library_art.current_file(lib.movies / MOVIE, "poster") is None
        assert lib.http == []

    async def test_same_origin_allowed(self, client, lib):
        resp = await client.put(
            _item_url("movie", MOVIE) + "/slots/poster/upload",
            content=jpeg_bytes(),
            headers={
                "content-type": "image/jpeg",
                "sec-fetch-site": "same-origin",
                "origin": "http://test",
            },
        )
        assert resp.status_code == 200
