"""Media player links (app.auth.media_links): one track, read-only, 12 hours.

The token is made and checked; a wrong track, an expired, tampered or missing
token gets the normal 401; the setting being off closes every link; sign-in off
hands out the plain URLs; nothing but GET/HEAD of the two media paths opens; the
playlist carries the token; Range requests work without a cookie; the token
stays out of the access log.
"""

from __future__ import annotations

import logging
import time
from urllib.parse import parse_qs, urlsplit

import itsdangerous.timed
import pytest
from sqlmodel import select

from app.auth import config as auth_config
from app.auth import media_links
from app.models import DiscJob, DiscTitle
from app.models.app_config import AppConfig
from app.models.disc_job import ContentType, JobState, TitleState
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_sign_in import (
    COOKIE,
    LOOPBACK,
    a_session,
    client,
    configure,
    fake,  # noqa: F401 — the sign-in fixture, used by name below
    ws_handshake,
)

MEDIA_BYTES = b"MKVFAKEPAYLOAD" * 16  # 224 bytes
SECRET = "unit-test-secret-" + "x" * 40


# Setup -----------------------------------------------------------------------


async def seed_track(tmp_path) -> tuple[int, int, int]:
    """A job with two ripped titles under staging. Returns (job id, title 1, title 2)."""
    staging = tmp_path / "staging"
    staging.mkdir()
    files = []
    for n in (1, 2):
        f = staging / f"title_0{n}.mkv"
        f.write_bytes(MEDIA_BYTES)
        files.append(f)
    async with _unit_session_factory() as db:
        row = (await db.execute(select(AppConfig))).scalar_one()
        row.staging_path = str(staging)
        row.library_movies_path = str(tmp_path / "movies")
        row.library_tv_path = str(tmp_path / "tv")
        db.add(row)
        job = DiscJob(
            drive_id="D:",
            volume_label="TEST_DISC",
            content_type=ContentType.TV,
            state=JobState.REVIEW_NEEDED,
            detected_title="Test Show",
            detected_season=1,
        )
        db.add(job)
        await db.commit()
        await db.refresh(job)
        ids = []
        for n, f in enumerate(files, start=1):
            title = DiscTitle(
                job_id=job.id,
                title_index=n,
                duration_seconds=1320,
                file_size_bytes=len(MEDIA_BYTES),
                state=TitleState.REVIEW,
                output_filename=str(f),
            )
            db.add(title)
            await db.commit()
            await db.refresh(title)
            ids.append(title.id)
    return job.id, ids[0], ids[1]


def tamper(token: str) -> str:
    """The token with one character in the middle of its signature changed."""
    head, _, signature = token.rpartition(".")
    i = len(signature) // 2
    swapped = "A" if signature[i] != "A" else "B"
    return f"{head}.{signature[:i]}{swapped}{signature[i + 1 :]}"


def token_of(url: str) -> str:
    return parse_qs(urlsplit(url).query)["token"][0]


def path_of(url: str) -> str:
    parts = urlsplit(url)
    return parts.path + ("?" + parts.query if parts.query else "")


async def links_on(**columns) -> auth_config.AuthConfig:
    return await configure(
        auth_public_base_url="https://rips.test", auth_media_links=True, **columns
    )


async def play_link(c, job_id: int, title_id: int, cookie: str):
    return await c.get(
        f"/api/jobs/{job_id}/titles/{title_id}/play-link",
        headers={"cookie": f"{COOKIE}={cookie}"},
    )


# The token itself --------------------------------------------------------------


class TestToken:
    def test_made_and_checked_for_exactly_one_track(self):
        token = media_links.make_token(SECRET, 7, 42)
        assert media_links.check_token(SECRET, token, 7, 42)
        assert not media_links.check_token(SECRET, token, 7, 43)
        assert not media_links.check_token(SECRET, token, 8, 42)
        assert not media_links.check_token(SECRET, token, 42, 7)

    def test_another_secret_or_a_tampered_token_fails(self):
        token = media_links.make_token(SECRET, 7, 42)
        assert not media_links.check_token("another-secret-" + "y" * 40, token, 7, 42)
        assert not media_links.check_token(SECRET, tamper(token), 7, 42)
        # A payload for another track with this one's signature.
        other = media_links.make_token(SECRET, 7, 43)
        spliced = other.split(".")[0] + "." + ".".join(token.split(".")[1:])
        assert not media_links.check_token(SECRET, spliced, 7, 43)

    @pytest.mark.parametrize("token", [None, "", "garbage", "a.b.c", "x" * 600])
    def test_malformed_or_missing_fails(self, token):
        assert not media_links.check_token(SECRET, token, 7, 42)

    def test_no_secret_makes_and_accepts_nothing(self):
        with pytest.raises(ValueError):
            media_links.make_token("", 7, 42)
        assert not media_links.check_token("", media_links.make_token(SECRET, 7, 42), 7, 42)

    def test_lasts_twelve_hours(self, monkeypatch):
        assert media_links.LINK_SECONDS == 12 * 3600
        real = itsdangerous.timed.TimestampSigner.get_timestamp
        monkeypatch.setattr(
            itsdangerous.timed.TimestampSigner,
            "get_timestamp",
            lambda self: int(time.time()) - 12 * 3600 - 5,
        )
        old = media_links.make_token(SECRET, 7, 42)
        monkeypatch.setattr(
            itsdangerous.timed.TimestampSigner,
            "get_timestamp",
            lambda self: int(time.time()) - 12 * 3600 + 60,
        )
        nearly = media_links.make_token(SECRET, 7, 42)
        monkeypatch.setattr(itsdangerous.timed.TimestampSigner, "get_timestamp", real)
        assert not media_links.check_token(SECRET, old, 7, 42)
        assert media_links.check_token(SECRET, nearly, 7, 42)

    @pytest.mark.parametrize(
        ("path", "target"),
        [
            ("/api/jobs/3/titles/9/media", (3, 9)),
            ("/api/jobs/3/titles/9/playlist.m3u", (3, 9)),
            ("/api/jobs/3/titles/9/media/", None),
            ("/api/jobs/3/titles/9/play-link", None),
            ("/api/jobs/3/titles/9/preview", None),
            ("/api/jobs/3/titles/9", None),
            ("/api/jobs/3", None),
            ("/api/jobs/-3/titles/9/media", None),
            ("/api/jobs/٣/titles/9/media", None),  # an Arabic-Indic digit
            ("/api/jobs/3/titles/9/playlistXm3u", None),
            ("/ws", None),
        ],
    )
    def test_only_the_two_media_paths_are_targets(self, path, target):
        assert media_links.link_target(path) == target

    def test_token_given_twice_counts_as_none(self):
        assert media_links.token_from_query(b"token=a") == "a"
        assert media_links.token_from_query(b"token=a&token=b") is None
        assert media_links.token_from_query(b"x=1") is None


# The endpoint and the middleware ----------------------------------------------


@pytest.mark.usefixtures("fake")
class TestSignInOff:
    async def test_plain_urls_that_never_expire(self, tmp_path):
        job_id, title_id, _ = await seed_track(tmp_path)
        async with client() as c:
            r = await c.get(f"/api/jobs/{job_id}/titles/{title_id}/play-link")
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["available"] is True
            assert body["expires_at"] is None
            assert (
                body["stream_url"] == f"https://rips.test/api/jobs/{job_id}/titles/{title_id}/media"
            )
            assert body["playlist_url"].endswith(f"/titles/{title_id}/playlist.m3u")
            assert "token" not in body["stream_url"] and "token" not in body["playlist_url"]
            playlist = await c.get(path_of(body["playlist_url"]))
            assert playlist.status_code == 200
            assert body["stream_url"] in playlist.text and "token" not in playlist.text

    async def test_a_track_without_a_file_is_404(self, tmp_path):
        job_id, title_id, _ = await seed_track(tmp_path)
        async with _unit_session_factory() as db:
            title = await db.get(DiscTitle, title_id)
            title.output_filename = None
            db.add(title)
            await db.commit()
        async with client() as c:
            r = await c.get(f"/api/jobs/{job_id}/titles/{title_id}/play-link")
        assert r.status_code == 404


@pytest.mark.usefixtures("fake")
class TestSettingOff:
    async def test_says_links_are_off_and_tokens_do_not_open(self, tmp_path):
        config = await configure(auth_public_base_url="https://rips.test")
        assert not config.media_links
        job_id, title_id, _ = await seed_track(tmp_path)
        cookie = await a_session(config)
        token = media_links.make_token(await auth_config.ensure_session_secret(), job_id, title_id)
        async with client() as c:
            r = await play_link(c, job_id, title_id, cookie)
            assert r.status_code == 200
            body = r.json()
            assert body["available"] is False
            assert body["stream_url"] is None and body["playlist_url"] is None
            assert "Settings, Sign-in" in body["detail"]
            media = await c.get(
                f"/api/jobs/{job_id}/titles/{title_id}/media", params={"token": token}
            )
            assert media.status_code == 401

    async def test_turning_it_off_closes_links_already_handed_out(self, tmp_path):
        config = await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        cookie = await a_session(config)
        async with client() as c:
            stream = (await play_link(c, job_id, title_id, cookie)).json()["stream_url"]
            assert (await c.get(path_of(stream))).status_code == 200
            await auth_config.write(auth_media_links=False)
            await auth_config.reload()
            assert (await c.get(path_of(stream))).status_code == 401


@pytest.mark.usefixtures("fake")
class TestLinksOn:
    async def test_signed_links_work_without_a_session(self, tmp_path):
        config = await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        cookie = await a_session(config)
        async with client() as c:
            r = await play_link(c, job_id, title_id, cookie)
            assert r.status_code == 200, r.text
            assert r.headers["cache-control"] == "no-store"
            body = r.json()
            assert body["available"] is True
            assert body["expires_at"] is not None
            stream, playlist = body["stream_url"], body["playlist_url"]
            assert stream.startswith(
                f"https://rips.test/api/jobs/{job_id}/titles/{title_id}/media?token="
            )
            assert playlist.startswith(
                f"https://rips.test/api/jobs/{job_id}/titles/{title_id}/playlist.m3u?token="
            )
            assert token_of(stream) == token_of(playlist)
            assert media_links.check_token(
                await auth_config.ensure_session_secret(), token_of(stream), job_id, title_id
            )

            # No cookie from here on: a media player.
            full = await c.get(path_of(stream))
            assert full.status_code == 200 and full.content == MEDIA_BYTES
            part = await c.get(path_of(stream), headers={"Range": "bytes=10-19"})
            assert part.status_code == 206 and part.content == MEDIA_BYTES[10:20]
            again = await c.get(path_of(stream), headers={"Range": "bytes=200-"})
            assert again.status_code == 206 and again.content == MEDIA_BYTES[200:]
            # HEAD gets past sign-in (the route itself answers only GET).
            assert (await c.head(path_of(stream))).status_code != 401

            m3u = await c.get(path_of(playlist))
            assert m3u.status_code == 200
            assert m3u.headers["cache-control"] == "no-store"
            lines = m3u.text.splitlines()
            assert lines[0] == "#EXTM3U"
            # The playlist reuses the token it was fetched with.
            assert lines[2] == stream
            assert (await c.get(path_of(lines[2]))).content == MEDIA_BYTES

    async def test_public_url_used_for_a_request_on_the_public_host(self, tmp_path):
        config = await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        cookie = await a_session(config)
        # Behind a TLS-terminating gateway the request arrives as http.
        async with client(base="http://rips.test") as c:
            body = (await play_link(c, job_id, title_id, cookie)).json()
        assert body["stream_url"].startswith("https://rips.test/")

    async def test_a_lan_address_gets_links_on_that_address(self, tmp_path):
        await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        # From this machine by IP (let in by address): the links stay on that address.
        async with client(peer=LOOPBACK, base="http://127.0.0.1:8000") as c:
            body = (await c.get(f"/api/jobs/{job_id}/titles/{title_id}/play-link")).json()
            assert body["stream_url"].startswith(
                f"http://127.0.0.1:8000/api/jobs/{job_id}/titles/{title_id}/media?token="
            )
            m3u = await c.get(f"/api/jobs/{job_id}/titles/{title_id}/playlist.m3u")
            # A playlist fetched without a link gets a fresh token for its track.
            url = m3u.text.splitlines()[2]
            assert url.startswith("http://127.0.0.1:8000/") and "token=" in url

    async def test_a_session_playlist_gets_a_token(self, tmp_path):
        config = await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        cookie = await a_session(config)
        async with client() as c:
            m3u = await c.get(
                f"/api/jobs/{job_id}/titles/{title_id}/playlist.m3u",
                headers={"cookie": f"{COOKIE}={cookie}"},
            )
            url = m3u.text.splitlines()[2]
            assert (await c.get(path_of(url))).content == MEDIA_BYTES

    async def test_wrong_track_expired_tampered_missing_get_401(self, tmp_path, monkeypatch):
        await links_on()
        job_id, title_id, other_title = await seed_track(tmp_path)
        secret = await auth_config.ensure_session_secret()
        good = media_links.make_token(secret, job_id, title_id)
        real = itsdangerous.timed.TimestampSigner.get_timestamp
        monkeypatch.setattr(
            itsdangerous.timed.TimestampSigner,
            "get_timestamp",
            lambda self: int(time.time()) - 13 * 3600,
        )
        expired = media_links.make_token(secret, job_id, title_id)
        monkeypatch.setattr(itsdangerous.timed.TimestampSigner, "get_timestamp", real)
        tampered = tamper(good)
        media = f"/api/jobs/{job_id}/titles/{title_id}/media"
        async with client() as c:
            assert (await c.get(media, params={"token": good})).status_code == 200
            for params in (
                {"token": expired},
                {"token": tampered},
                {"token": ""},
                {},
                {"token": "not-a-token"},
                [("token", good), ("token", good)],
            ):
                r = await c.get(media, params=params)
                assert r.status_code == 401, params
                assert r.json() == {"detail": "Sign-in required"}
            # The right token on the other title, or another job's path.
            other = await c.get(
                f"/api/jobs/{job_id}/titles/{other_title}/media", params={"token": good}
            )
            assert other.status_code == 401
            other_job = await c.get(
                f"/api/jobs/{job_id + 1}/titles/{title_id}/media", params={"token": good}
            )
            assert other_job.status_code == 401

    async def test_nothing_else_opens(self, tmp_path):
        await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        token = media_links.make_token(await auth_config.ensure_session_secret(), job_id, title_id)
        q = {"token": token}
        base = f"/api/jobs/{job_id}/titles/{title_id}"
        async with client() as c:
            for path in (
                f"/api/jobs/{job_id}",
                "/api/jobs",
                f"{base}/play-link",
                f"{base}/media/",
                f"{base}/preview",
                "/api/config",
                "/api/auth/settings",
            ):
                r = await c.get(path, params=q)
                assert r.status_code == 401, path
            for method in ("POST", "PUT", "DELETE", "PATCH"):
                r = await c.request(method, f"{base}/media", params=q)
                assert r.status_code == 401, method
                r = await c.request(method, f"{base}/playlist.m3u", params=q)
                assert r.status_code == 401, method
        closed = await ws_handshake([])
        assert closed == {"type": "websocket.close", "code": 1008}

    async def test_websocket_on_the_media_path_stays_closed(self, tmp_path):
        await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        token = media_links.make_token(await auth_config.ensure_session_secret(), job_id, title_id)
        from app.main import app

        sent = []
        incoming = [{"type": "websocket.connect"}]

        async def receive():
            return incoming.pop(0) if incoming else {"type": "websocket.disconnect"}

        async def send(message):
            sent.append(message)

        path = f"/api/jobs/{job_id}/titles/{title_id}/media"
        scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "scheme": "wss",
            "path": path,
            "raw_path": path.encode(),
            "query_string": f"token={token}".encode(),
            "headers": [(b"host", b"rips.test")],
            "client": ("203.0.113.5", 50123),
            "server": ("rips.test", 443),
            "subprotocols": [],
            "state": {},
        }
        await app(scope, receive, send)
        assert sent[0] == {"type": "websocket.close", "code": 1008}

    async def test_the_play_link_itself_needs_a_session(self, tmp_path):
        await links_on()
        job_id, title_id, _ = await seed_track(tmp_path)
        async with client() as c:
            r = await c.get(f"/api/jobs/{job_id}/titles/{title_id}/play-link")
        assert r.status_code == 401


# The setting -------------------------------------------------------------------


@pytest.mark.usefixtures("fake")
class TestSetting:
    async def test_off_by_default_and_admins_turn_it_on(self):
        config = await configure(auth_admin_groups="Engram Admins")
        admin = await a_session(config, groups=("Engram Admins", "family"))
        member = await a_session(config, groups=("family",))
        async with client() as c:
            s = await c.get("/api/auth/settings", headers={"cookie": f"{COOKIE}={admin}"})
            assert s.status_code == 200
            assert s.json()["media_links"] is False
            assert s.json()["env_names"]["media_links"] == "ENGRAM_AUTH_MEDIA_LINKS"
            refused = await c.put(
                "/api/auth/settings",
                json={"media_links": True},
                headers={"cookie": f"{COOKIE}={member}"},
            )
            assert refused.status_code == 403
            assert auth_config.current().media_links is False
            ok = await c.put(
                "/api/auth/settings",
                json={"media_links": True},
                headers={"cookie": f"{COOKIE}={admin}"},
            )
            assert ok.status_code == 200, ok.text
            assert ok.json()["media_links"] is True
        assert auth_config.current().media_links is True

    async def test_while_sign_in_is_off_it_needs_the_setup_code(self):
        await configure(enabled=False)
        async with client() as c:
            r = await c.put("/api/auth/settings", json={"media_links": True})
        assert r.status_code == 403
        assert auth_config.current().media_links is False

    def test_environment_variable(self):
        on = auth_config.resolve({}, {"ENGRAM_AUTH_MEDIA_LINKS": "true"})
        assert on.media_links is True and "media_links" in on.locked
        # An unrecognised value opens nothing.
        assert auth_config.resolve({}, {"ENGRAM_AUTH_MEDIA_LINKS": "maybe"}).media_links is False
        assert auth_config.resolve({"auth_media_links": True}, {}).media_links is True
        assert auth_config.resolve({}, {}).media_links is False


# The access log ----------------------------------------------------------------


class TestAccessLog:
    def test_token_is_redacted_from_uvicorn_access_lines(self):
        record = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            1,
            '%s - "%s %s HTTP/%s" %d',
            (
                "203.0.113.5:5000",
                "GET",
                "/api/jobs/1/titles/2/media?token=abc.def.ghi&x=1",
                "1.1",
                200,
            ),
            None,
        )
        assert media_links.RedactTokenFilter().filter(record)
        line = record.getMessage()
        assert "abc.def.ghi" not in line
        assert "/api/jobs/1/titles/2/media?token=***&x=1" in line

    def test_installed_on_the_access_logger(self):
        import app.main  # noqa: F401 — installs it

        access = logging.getLogger("uvicorn.access")
        assert any(isinstance(f, media_links.RedactTokenFilter) for f in access.filters)
