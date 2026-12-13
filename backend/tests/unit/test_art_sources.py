"""Art sources and image downloads, with every HTTP request stubbed (httpx.MockTransport)."""

from __future__ import annotations

import json

import httpx
import pytest

from app.core import art_sources as src
from app.core.art_sources import ArtIds
from app.core.library_art import ArtError
from tests.unit.art_fixtures import jpeg_bytes

TMDB_MOVIE_IMAGES = {
    "posters": [
        {
            "file_path": "/p1.jpg",
            "iso_639_1": "en",
            "width": 2000,
            "height": 3000,
            "vote_average": 5.6,
            "vote_count": 10,
        },
        {
            "file_path": "/p2.jpg",
            "iso_639_1": "fr",
            "width": 1000,
            "height": 1500,
            "vote_average": 9.0,
            "vote_count": 3,
        },
    ],
    "backdrops": [
        {
            "file_path": "/b1.jpg",
            "iso_639_1": None,
            "width": 3840,
            "height": 2160,
            "vote_average": 5.0,
        },
        {
            "file_path": "/b2.jpg",
            "iso_639_1": "en",
            "width": 1920,
            "height": 1080,
            "vote_average": 4.0,
        },
    ],
    "logos": [
        {"file_path": "/l1.png", "iso_639_1": "en", "width": 800, "height": 300},
        {"file_path": "/l2.svg", "iso_639_1": "en", "width": 800, "height": 300},
    ],
}

FANART_MOVIE = {
    "name": "The Matrix",
    "hdmovielogo": [
        {
            "id": "1",
            "url": "http://assets.fanart.tv/fanart/movies/603/hdmovielogo/m.png",
            "lang": "en",
            "likes": "4",
        }
    ],
    "moviedisc": [
        {
            "id": "2",
            "url": "https://assets.fanart.tv/fanart/movies/603/moviedisc/d.png",
            "lang": "en",
            "likes": "1",
            "disc": "1",
        }
    ],
    "moviebackground": [
        {
            "id": "3",
            "url": "https://assets.fanart.tv/fanart/movies/603/moviebackground/b.jpg",
            "lang": "",
            "likes": "2",
        },
        {"id": "4", "url": "https://evil.example/fanart/x.jpg", "lang": "", "likes": "9"},
    ],
    "movieposter": [
        {
            "id": "5",
            "url": "https://assets.fanart.tv/fanart/movies/603/movieposter/p.jpg",
            "lang": "ru",
            "likes": "9",
        }
    ],
}


@pytest.fixture
def requests_seen(monkeypatch):
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        url = str(request.url)
        if request.url.host == "api.themoviedb.org":
            if request.url.path == "/3/movie/603/images":
                return httpx.Response(200, json=TMDB_MOVIE_IMAGES)
            if request.url.path == "/3/tv/3452/images":
                return httpx.Response(200, json={"posters": [], "backdrops": [], "logos": []})
            if request.url.path == "/3/tv/3452/season/1/images":
                return httpx.Response(
                    200, json={"posters": [{"file_path": "/s1.jpg", "iso_639_1": "en"}]}
                )
            return httpx.Response(404)
        if request.url.host == "webservice.fanart.tv":
            if request.url.path == "/v3.2/movies/603":
                return httpx.Response(200, json=FANART_MOVIE)
            if request.url.path == "/v3.2/tv/77526":
                return httpx.Response(
                    200,
                    json={
                        "seasonposter": [
                            {
                                "url": "https://assets.fanart.tv/fanart/tv/77526/seasonposter/a.jpg",
                                "lang": "en",
                                "season": "1",
                            },
                            {
                                "url": "https://assets.fanart.tv/fanart/tv/77526/seasonposter/b.jpg",
                                "lang": "en",
                                "season": "all",
                            },
                        ]
                    },
                )
            return httpx.Response(401)
        raise AssertionError(f"unexpected request {url}")

    monkeypatch.setattr(src, "_transport", httpx.MockTransport(handler))
    return seen


class TestTmdb:
    def test_movie_candidates(self, requests_seen):
        found = src.TmdbSource("k" * 50).list_images("movie", ArtIds(tmdb=603))
        by_slot: dict[str, list] = {}
        for c in found:
            by_slot.setdefault(c.slot, []).append(c)
        assert [c.url for c in by_slot["poster"]] == [
            "https://image.tmdb.org/t/p/original/p1.jpg",
            "https://image.tmdb.org/t/p/original/p2.jpg",
        ]
        assert by_slot["poster"][0].thumb_url == "https://image.tmdb.org/t/p/w342/p1.jpg"
        assert by_slot["poster"][0].width == 2000 and by_slot["poster"][0].votes == 5.6
        assert len(by_slot["backdrop"]) == 2
        assert [c.url for c in by_slot["thumb"]] == ["https://image.tmdb.org/t/p/original/b2.jpg"]
        assert [c.url for c in by_slot["logo"]] == [
            "https://image.tmdb.org/t/p/original/l1.png"
        ]  # no SVG
        req = requests_seen[0]
        assert req.headers["authorization"] == "Bearer " + "k" * 50
        assert req.url.params["include_image_language"] == "en,null"

    def test_language_includes_the_titles_own(self, requests_seen):
        src.TmdbSource("short").list_images("movie", ArtIds(tmdb=603, language="fr"))
        assert requests_seen[0].url.params["include_image_language"] == "en,fr,null"
        assert requests_seen[0].url.params["api_key"] == "short"

    def test_cached(self, requests_seen):
        s = src.TmdbSource("k" * 50)
        s.list_images("movie", ArtIds(tmdb=603))
        s.list_images("movie", ArtIds(tmdb=603))
        assert len(requests_seen) == 1

    def test_season_posters(self, requests_seen):
        found = src.TmdbSource("k" * 50).list_images("show", ArtIds(tmdb=3452, seasons=[1]))
        assert [(c.slot, c.season, c.url) for c in found] == [
            ("season", 1, "https://image.tmdb.org/t/p/original/s1.jpg")
        ]

    def test_no_id_no_request(self, requests_seen):
        assert src.TmdbSource("k").list_images("movie", ArtIds()) == []
        assert requests_seen == []

    def test_allows(self):
        s = src.TmdbSource("k")
        assert s.allows("https://image.tmdb.org/t/p/original/abc_D-1.jpg")
        assert not s.allows("http://image.tmdb.org/t/p/original/abc.jpg")
        assert not s.allows("https://image.tmdb.org/t/p/original/../x.jpg")
        assert not s.allows("https://image.tmdb.org.evil.com/t/p/original/abc.jpg")
        assert not s.allows("https://image.tmdb.org/t/p/original/abc.svg")


class TestFanart:
    def test_movie_candidates(self, requests_seen):
        found = src.FanartSource("fk").list_images("movie", ArtIds(tmdb=603))
        got = {(c.slot, c.url, c.language) for c in found}
        assert got == {
            ("logo", "https://assets.fanart.tv/fanart/movies/603/hdmovielogo/m.png", "en"),
            ("disc", "https://assets.fanart.tv/fanart/movies/603/moviedisc/d.png", "en"),
            ("backdrop", "https://assets.fanart.tv/fanart/movies/603/moviebackground/b.jpg", None),
        }  # off-host URL and the Russian poster dropped
        logo = next(c for c in found if c.slot == "logo")
        assert logo.likes == 4
        assert logo.thumb_url == "https://assets.fanart.tv/preview/movies/603/hdmovielogo/m.png"
        assert requests_seen[0].url.params["api_key"] == "fk"

    def test_tv_needs_tvdb(self, requests_seen):
        assert src.FanartSource("fk").list_images("show", ArtIds(tmdb=3452)) == []
        assert requests_seen == []
        found = src.FanartSource("fk").list_images(
            "show", ArtIds(tmdb=3452, tvdb=77526, seasons=[1])
        )
        assert [(c.slot, c.season) for c in found] == [("season", 1)]  # "all" skipped

    def test_bad_key_gives_nothing(self, requests_seen):
        assert src.FanartSource("bad").list_images("movie", ArtIds(tmdb=999)) == []

    def test_check_key(self, requests_seen):
        assert src.check_fanart_key("fk") == (True, "Key works.")
        assert src.check_fanart_key("") == (False, "No key.")

    def test_check_key_refused(self, monkeypatch):
        monkeypatch.setattr(src, "_transport", httpx.MockTransport(lambda r: httpx.Response(401)))
        ok, msg = src.check_fanart_key("bad")
        assert not ok and "refused" in msg


class TestRank:
    def test_language_then_votes(self):
        c = [
            src.Candidate("tmdb", "poster", "u1", "t", language=None, votes=9),
            src.Candidate("tmdb", "poster", "u2", "t", language="en", votes=1),
            src.Candidate("tmdb", "poster", "u3", "t", language="en", votes=5),
            src.Candidate("tmdb", "backdrop", "u4", "t", language="en", votes=9),
            src.Candidate("tmdb", "backdrop", "u5", "t", language=None, votes=1),
        ]
        ranked = [x.url for x in src.rank(c)]
        assert ranked.index("u3") < ranked.index("u2") < ranked.index("u1")
        assert ranked.index("u5") < ranked.index("u4")  # textless backdrops first


class TestFetchSsrf:
    @pytest.fixture(autouse=True)
    def public_dns(self, monkeypatch):
        table = {
            "img.example.com": ["93.184.216.34"],
            "private.example.com": ["10.0.0.5"],
            "mixed.example.com": ["93.184.216.34", "127.0.0.1"],
            "meta.example.com": ["169.254.169.254"],
            "v6.example.com": ["::ffff:192.168.1.1"],
        }

        def resolve(host):
            if host not in table:
                raise OSError("nxdomain")
            return table[host]

        monkeypatch.setattr(src, "_resolve", resolve)

    @pytest.mark.parametrize(
        "url",
        [
            "file:///etc/passwd",
            "ftp://img.example.com/a.jpg",
            "gopher://img.example.com/",
            "http://127.0.0.1/a.jpg",
            "http://[::1]/a.jpg",
            "http://169.254.169.254/latest/meta-data",
            "http://localhost/a.jpg",
            "http://8.8.8.8/a.jpg",
            "http://private.example.com/a.jpg",
            "http://mixed.example.com/a.jpg",
            "http://meta.example.com/a.jpg",
            "http://v6.example.com/a.jpg",
            "http://nas.local/a.jpg",
            "http://user:pw@img.example.com/a.jpg",
            "http://img.example.com:8080/a.jpg",
            "http://nope.example.com/a.jpg",
        ],
    )
    def test_refused_before_any_request(self, url, monkeypatch):
        def fail(_r):
            raise AssertionError("no request may be made")

        monkeypatch.setattr(src, "_transport", httpx.MockTransport(fail))
        with pytest.raises(ArtError):
            src.fetch_image(url)

    def test_ok(self, monkeypatch):
        monkeypatch.setattr(
            src,
            "_transport",
            httpx.MockTransport(lambda r: httpx.Response(200, content=jpeg_bytes())),
        )
        assert src.fetch_image("https://img.example.com/a.jpg") == jpeg_bytes()

    def test_redirect_to_private_refused(self, monkeypatch):
        calls = []

        def handler(r):
            calls.append(str(r.url))
            return httpx.Response(302, headers={"location": "http://private.example.com/x.jpg"})

        monkeypatch.setattr(src, "_transport", httpx.MockTransport(handler))
        with pytest.raises(ArtError, match="private"):
            src.fetch_image("https://img.example.com/a.jpg")
        assert calls == ["https://img.example.com/a.jpg"]

    def test_redirect_followed_when_public(self, monkeypatch):
        def handler(r):
            if r.url.path == "/a.jpg":
                return httpx.Response(301, headers={"location": "/b.jpg"})
            return httpx.Response(200, content=b"img")

        monkeypatch.setattr(src, "_transport", httpx.MockTransport(handler))
        assert src.fetch_image("https://img.example.com/a.jpg") == b"img"

    def test_redirect_loop(self, monkeypatch):
        monkeypatch.setattr(
            src,
            "_transport",
            httpx.MockTransport(lambda r: httpx.Response(302, headers={"location": "/again"})),
        )
        with pytest.raises(ArtError, match="redirects"):
            src.fetch_image("https://img.example.com/a.jpg")

    def test_size_cap(self, monkeypatch):
        monkeypatch.setattr(src, "MAX_IMAGE_BYTES", 100)
        monkeypatch.setattr(
            src,
            "_transport",
            httpx.MockTransport(lambda r: httpx.Response(200, content=b"x" * 101)),
        )
        with pytest.raises(ArtError, match="20 MB"):
            src.fetch_image("https://img.example.com/a.jpg")

    def test_http_error_status(self, monkeypatch):
        monkeypatch.setattr(src, "_transport", httpx.MockTransport(lambda r: httpx.Response(404)))
        with pytest.raises(ArtError, match="404"):
            src.fetch_image("https://img.example.com/a.jpg")


def test_api_errors_do_not_log_the_key(monkeypatch, caplog):
    from loguru import logger

    messages: list[str] = []
    handle = logger.add(messages.append, level="DEBUG")
    try:
        monkeypatch.setattr(src, "_transport", httpx.MockTransport(lambda r: httpx.Response(500)))
        assert src.FanartSource("SECRETKEY123").list_images("movie", ArtIds(tmdb=1)) == []

        def boom(r):
            raise httpx.ConnectError(
                "failed for https://webservice.fanart.tv/?api_key=SECRETKEY123"
            )

        monkeypatch.setattr(src, "_transport", httpx.MockTransport(boom))
        assert src.FanartSource("SECRETKEY123").list_images("movie", ArtIds(tmdb=2)) == []
    finally:
        logger.remove(handle)
    assert messages and not any("SECRETKEY123" in m for m in messages)
    json.dumps(messages)
    # httpx's own request log (stdlib logging) has the key blanked out too.
    assert caplog.records
    assert not any("SECRETKEY123" in r.getMessage() for r in caplog.records)
    assert any("api_key=***" in r.getMessage() for r in caplog.records)
