"""Integration tests for static file serving MIME types (Issue #110).

Verifies that CSS/JS/SVG assets are served with the correct Content-Type
headers even when the Windows Registry MIME mappings are corrupted.
"""

import mimetypes

import pytest
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from httpx import ASGITransport, AsyncClient


@pytest.fixture()
def static_root(tmp_path):
    """Create a minimal static directory with one file per asset type."""
    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "styles.css").write_text("body { background: #0b1120; }")
    (assets / "bundle.js").write_text("console.log('engram');")
    (assets / "icon.svg").write_text("<svg></svg>")
    return tmp_path


@pytest.fixture(autouse=True)
def restore_mime_types():
    """Save and restore mimetypes state around each test."""
    mimetypes.init()
    saved = dict(mimetypes.types_map)
    yield
    mimetypes.types_map.clear()
    mimetypes.types_map.update(saved)


async def _make_app(static_root):
    app = FastAPI()
    app.mount("/assets", StaticFiles(directory=str(static_root / "assets")), name="assets")
    return app


async def test_css_served_with_correct_content_type(static_root):
    """CSS must be served as text/css so browsers apply the stylesheet."""
    mimetypes.add_type("text/css", ".css")
    app = await _make_app(static_root)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/assets/styles.css")

    assert response.status_code == 200
    assert "text/css" in response.headers["content-type"]


async def test_js_served_with_correct_content_type(static_root):
    """JS must be served as application/javascript so browsers execute the module."""
    mimetypes.add_type("application/javascript", ".js")
    app = await _make_app(static_root)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/assets/bundle.js")

    assert response.status_code == 200
    assert "javascript" in response.headers["content-type"]


async def test_svg_served_with_correct_content_type(static_root):
    """SVG must be served as image/svg+xml."""
    mimetypes.add_type("image/svg+xml", ".svg")
    app = await _make_app(static_root)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/assets/icon.svg")

    assert response.status_code == 200
    assert "svg" in response.headers["content-type"]


async def test_corrupted_registry_causes_wrong_css_content_type(static_root):
    """Demonstrates the bug: corrupted Registry → CSS served as text/plain."""
    mimetypes.types_map[".css"] = "text/plain"
    app = await _make_app(static_root)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/assets/styles.css")

    assert response.status_code == 200
    # Without the fix, CSS is rejected by browsers (they see text/plain)
    assert "text/plain" in response.headers["content-type"]


async def test_brand_favicon_served_not_spa_fallback(tmp_path):
    """index.html links /brand/favicons/*; they must be served as images, not
    fall through to the SPA catch-all as text/html (no favicon in the tab)."""
    from fastapi.responses import FileResponse

    from app.main import mount_brand_assets

    (tmp_path / "assets").mkdir()
    favicons = tmp_path / "brand" / "favicons"
    favicons.mkdir(parents=True)
    (favicons / "favicon.svg").write_text("<svg></svg>")
    (tmp_path / "index.html").write_text("<html></html>")

    app = FastAPI()
    mount_brand_assets(app, tmp_path)

    @app.get("/{full_path:path}")
    async def spa(full_path: str):
        return FileResponse(tmp_path / "index.html")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        icon = await client.get("/brand/favicons/favicon.svg")
        missing = await client.get("/brand/favicons/nope.png")
        route = await client.get("/history")

    assert icon.status_code == 200
    assert "svg" in icon.headers["content-type"]
    assert missing.status_code == 404
    assert "text/html" in route.headers["content-type"]


def test_only_brand_is_mounted(tmp_path):
    """Only /brand gets a mount: /assets keeps its own immutable mount, and
    other subdirectories are not exposed."""
    from app.main import mount_brand_assets

    for name in ("assets", "brand", "other"):
        (tmp_path / name).mkdir()

    app = FastAPI()
    mount_brand_assets(app, tmp_path)

    assert [r.path for r in app.routes if r.path in {"/assets", "/brand", "/other"}] == ["/brand"]


def test_no_brand_dir_is_a_no_op(tmp_path):
    """An older or partial build without brand/ must not fail at startup."""
    from app.main import mount_brand_assets

    app = FastAPI()
    mount_brand_assets(app, tmp_path)

    assert "/brand" not in [r.path for r in app.routes]


def test_v1_routes_get_the_old_page_and_the_rest_the_main_page(tmp_path):
    """The interface has /; the old one is kept beside it under /v1."""
    from app.main import spa_index

    (tmp_path / "index.html").write_text("main")
    (tmp_path / "v1").mkdir()
    (tmp_path / "v1" / "index.html").write_text("old")

    assert spa_index(tmp_path, "v1") == tmp_path / "v1" / "index.html"
    assert spa_index(tmp_path, "v1/review/12") == tmp_path / "v1" / "index.html"
    assert spa_index(tmp_path, "review/12") == tmp_path / "index.html"
    assert spa_index(tmp_path, "") == tmp_path / "index.html"
    # "v1x" is a main-app route, not the old interface.
    assert spa_index(tmp_path, "v1x") == tmp_path / "index.html"


def test_v1_routes_fall_back_to_the_main_page_without_an_old_build(tmp_path):
    from app.main import spa_index

    (tmp_path / "index.html").write_text("main")
    assert spa_index(tmp_path, "v1/review/12") == tmp_path / "index.html"


def test_v2_addresses_move_to_the_same_page_at_the_root():
    """The interface used to live under /v2: old bookmarks still land."""
    from app.main import moved_from_v2

    assert moved_from_v2("v2") == "/"
    assert moved_from_v2("v2/") == "/"
    assert moved_from_v2("v2/review/12") == "/review/12"
    assert moved_from_v2("v2/history") == "/history"
    # Never a protocol-relative address, whatever follows the prefix.
    assert moved_from_v2("v2//evil.example") == "/evil.example"
    assert moved_from_v2("review/12") is None
    assert moved_from_v2("v2x") is None
    assert moved_from_v2("v1/review/12") is None


@pytest.fixture()
def built_frontend(tmp_path):
    """A build laid out like backend/app/static: the two pages, the web app
    manifest and icons, a hashed asset."""
    (tmp_path / "index.html").write_text("main")
    (tmp_path / "v1").mkdir()
    (tmp_path / "v1" / "index.html").write_text("old")
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "index-AbC123.js").write_text("console.log('engram');")
    (tmp_path / "manifest.webmanifest").write_text('{"name": "Engram"}')
    web = tmp_path / "brand" / "web"
    web.mkdir(parents=True)
    for name in ("icon-192.png", "maskable-512.png", "apple-touch-icon.png"):
        (web / name).write_bytes(b"\x89PNG\r\n\x1a\n")
    return tmp_path


async def _get(static_dir, *paths):
    from app.main import mount_frontend

    app = FastAPI()
    mount_frontend(app, static_dir)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        return [await client.get(path) for path in paths]


async def test_web_app_manifest_is_served_as_a_manifest(built_frontend):
    """The installable app's manifest is a root file, not an SPA route: as
    application/manifest+json, revalidated on each fetch so a changed name or
    icon reaches installed apps."""
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    (manifest,) = await _get(built_frontend, "/manifest.webmanifest")

    assert manifest.status_code == 200
    assert manifest.headers["content-type"].startswith("application/manifest+json")
    assert manifest.headers["cache-control"] == "no-cache"
    assert manifest.json() == {"name": "Engram"}


async def test_web_app_icons_are_served_as_images(built_frontend):
    icon, maskable, touch = await _get(
        built_frontend,
        "/brand/web/icon-192.png",
        "/brand/web/maskable-512.png",
        "/brand/web/apple-touch-icon.png",
    )
    for response in (icon, maskable, touch):
        assert response.status_code == 200
        assert response.headers["content-type"] == "image/png"


async def test_spa_fallback_still_serves_both_pages(built_frontend):
    """Root files don't swallow routes: screens get the main page, /v1 the old
    one, an unknown root file the main page (not a 500), /v2 moves to /."""
    review, history, old, unknown, moved, asset = await _get(
        built_frontend,
        "/review/12",
        "/history",
        "/v1/review/12",
        "/sw.js",
        "/v2/history",
        "/assets/index-AbC123.js",
    )
    assert review.text == "main"
    assert review.headers["cache-control"] == "no-cache"
    assert history.text == "main"
    assert old.text == "old"
    assert unknown.status_code == 200
    assert unknown.text == "main"
    assert moved.status_code == 307
    assert moved.headers["location"] == "/history"
    assert "immutable" in asset.headers["cache-control"]


def test_root_static_files_lists_only_root_files(built_frontend):
    from app.main import root_static_files

    files = root_static_files(built_frontend)
    assert set(files) == {"manifest.webmanifest"}
    assert files["manifest.webmanifest"] == built_frontend / "manifest.webmanifest"
