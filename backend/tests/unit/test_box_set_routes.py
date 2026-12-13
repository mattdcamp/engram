"""Box-set routes: start, progress, finish, list, collections, apply-anyway.

Temporary in-memory database (the unit conftest), a temp-dir library and
stubbed TMDB: nothing reaches the network.
"""

from __future__ import annotations

import json

import pytest
from httpx import ASGITransport, AsyncClient

import app.api.library_routes as library_routes
import app.matcher.tmdb_client as tmdb_client
from app.database import get_session
from app.main import app
from app.models import BoxSet, DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from tests.unit.conftest import _unit_session_factory

GOT = 1399

SHOW = {
    "name": "Game of Thrones",
    "first_air_date": "2011-04-17",
    "poster_path": "/got.jpg",
    "seasons": [
        {"season_number": 0, "episode_count": 5, "air_date": "2010-12-05"},
        {"season_number": 1, "episode_count": 3, "air_date": "2011-04-17"},
        {"season_number": 2, "episode_count": 2, "air_date": "2012-04-01"},
    ],
    "last_episode_to_air": {"season_number": 2, "episode_number": 2},
}


class StubRosters:
    def __init__(self, api_key, namespaces):
        self.namespaces = namespaces

    def show(self, tmdb_id):
        return SHOW

    def season(self, tmdb_id, season):
        count = {1: 3, 2: 2}[season]
        return [
            {"episode_number": e, "name": f"Ep {e}", "air_date": "2011-05-01"}
            for e in range(1, count + 1)
        ]


@pytest.fixture
def env(monkeypatch, tmp_path):
    """A TV and a movie library under tmp_path, a TMDB key, and TMDB stubbed."""
    import app.services.config_service as config_service

    tv = tmp_path / "tv"
    movies = tmp_path / "movies"
    tv.mkdir()
    movies.mkdir()

    async def fake_config():
        config = config_service._make_default_config()
        config.library_tv_path = str(tv)
        config.library_movies_path = str(movies)
        config.tmdb_api_key = "stub-key"
        return config

    monkeypatch.setattr(config_service, "get_config", fake_config)
    monkeypatch.setattr(tmdb_client, "fetch_show_details", lambda tmdb_id: SHOW)
    monkeypatch.setattr(library_routes, "TmdbRosterSource", StubRosters)
    movie_details = {
        671: {"title": "Philosopher's Stone", "release_date": "2001-11-16", "runtime": 152},
        672: {"title": "Chamber of Secrets", "release_date": "2002-11-15", "runtime": 161},
    }
    monkeypatch.setattr(tmdb_client, "fetch_movie_details", lambda i: movie_details.get(i))
    monkeypatch.setattr(
        tmdb_client,
        "fetch_collection",
        lambda cid, key: {
            "collection_id": cid,
            "name": "Harry Potter Collection",
            "poster_path": "/hp.jpg",
            "parts": [
                {"tmdb_id": 671, "title": "Philosopher's Stone", "year": 2001},
                {"tmdb_id": 672, "title": "Chamber of Secrets", "year": 2002},
            ],
        },
    )
    monkeypatch.setattr(
        tmdb_client,
        "search_collections",
        lambda q, key: [{"collection_id": 1241, "name": "Harry Potter", "poster_path": None}],
    )
    return tv, movies


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


def _episode(root, season, episode):
    path = root / "Game of Thrones (2011) {tmdb-1399}" / f"Season {season:02d}"
    path.mkdir(parents=True, exist_ok=True)
    (path / f"Game of Thrones - S{season:02d}E{episode:02d}.mkv").write_bytes(b"")


async def _job(**kwargs) -> DiscJob:
    values = dict(
        drive_id="E:",
        volume_label="GOT_S1_D1",
        content_type=ContentType.TV,
        state=JobState.COMPLETED,
        tmdb_id=GOT,
        detected_title="Game of Thrones",
        detected_season=1,
        disc_number=1,
    )
    values.update(kwargs)
    async with _unit_session_factory() as session:
        job = DiscJob(**values)
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job


async def _matched(job_id, code, index=0):
    async with _unit_session_factory() as session:
        session.add(
            DiscTitle(
                job_id=job_id,
                title_index=index,
                duration_seconds=3000,
                file_size_bytes=1,
                state=TitleState.COMPLETED,
                matched_episode=code,
            )
        )
        await session.commit()


@pytest.mark.asyncio
class TestTvSet:
    async def test_no_set_active(self, client, env):
        assert (await client.get("/api/sets/active")).json() == {"box_set": None}
        assert (await client.get("/api/sets")).json() == {"sets": []}

    async def test_start_progress_finish(self, client, env):
        tv, _ = env
        started = await client.post(
            "/api/sets", json={"kind": "tv", "tmdb_id": GOT, "season_first": 1, "season_last": 2}
        )
        assert started.status_code == 201
        body = started.json()
        assert body["name"] == "Game of Thrones"
        assert (body["year"], body["active"], body["season_last"]) == (2011, True, 2)

        # One at a time.
        again = await client.post("/api/sets", json={"kind": "tv", "tmdb_id": 1396})
        assert again.status_code == 409

        _episode(tv, 1, 1)
        _episode(tv, 1, 2)
        disc = await _job(
            box_set_id=body["id"], volume_label="GOT_S1_D1", state=JobState.REVIEW_NEEDED
        )
        await _matched(disc.id, "S01E03")
        other = await _job(volume_label="GOT_S2_D1", detected_season=2)  # not under the set
        await _matched(other.id, "S02E01")

        active = (await client.get("/api/sets/active")).json()["box_set"]
        assert (active["in_library"], active["total"], active["complete"]) == (2, 5, False)
        assert active["disc_count"] == 1
        s1, s2 = active["seasons"]
        assert (s1["season_number"], s1["status"], s1["aired"], s1["in_library"]) == (
            1,
            "gaps",
            3,
            2,
        )
        assert s1["pending"] == [3]
        assert s1["discs"] == [
            {
                "job_id": disc.id,
                "label": "GOT_S1_D1",
                "season": 1,
                "disc_number": 1,
                "outcome": "review",
                "episodes": 1,
            }
        ]
        # Missing S2 episodes name the disc known to hold them (any past rip).
        assert s2["status"] == "not_started"
        assert s2["missing"][0]["discs"][0]["job_id"] == other.id
        # S1's last episode is on a disc in review: next is S2 disc 1.
        assert active["next"] == {"season": 2, "disc_number": 1}
        assert active["library_folder"] == "Game of Thrones (2011) {tmdb-1399}"

        finished = await client.post(f"/api/sets/{body['id']}/finish")
        assert finished.status_code == 200
        assert finished.json()["active"] is False
        assert (await client.post(f"/api/sets/{body['id']}/finish")).status_code == 409
        assert (await client.get("/api/sets/active")).json() == {"box_set": None}
        listed = (await client.get("/api/sets")).json()["sets"]
        assert [(s["id"], s["active"], s["disc_count"]) for s in listed] == [(body["id"], False, 1)]
        # A finished set still reports its progress.
        assert (await client.get(f"/api/sets/{body['id']}")).json()["seasons"][0]["in_library"] == 2

    async def test_complete(self, client, env):
        tv, _ = env
        for season, episode in [(1, 1), (1, 2), (1, 3), (2, 1), (2, 2)]:
            _episode(tv, season, episode)
        await client.post("/api/sets", json={"kind": "tv", "tmdb_id": GOT})
        active = (await client.get("/api/sets/active")).json()["box_set"]
        # No range: every season but specials.
        assert [s["season_number"] for s in active["seasons"]] == [1, 2]
        assert active["complete"] is True
        assert active["next"] is None

    async def test_bad_requests(self, client, env):
        assert (await client.post("/api/sets", json={"kind": "tv"})).status_code == 422
        backwards = await client.post(
            "/api/sets", json={"kind": "tv", "tmdb_id": GOT, "season_first": 3, "season_last": 1}
        )
        assert backwards.status_code == 422
        assert (await client.post("/api/sets", json={"kind": "movie"})).status_code == 422
        assert (await client.get("/api/sets/999")).status_code == 404
        assert (await client.post("/api/sets/999/finish")).status_code == 404


@pytest.mark.asyncio
class TestMovieSet:
    async def test_collection_progress(self, client, env):
        _, movies = env
        found = await client.get("/api/sets/collections/search", params={"query": "harry"})
        assert found.json() == {
            "results": [{"collection_id": 1241, "name": "Harry Potter", "poster_path": None}]
        }
        started = await client.post("/api/sets", json={"kind": "movie", "tmdb_id": 1241})
        assert started.status_code == 201
        body = started.json()
        assert (body["name"], body["movie_count"], body["kind"]) == (
            "Harry Potter Collection",
            2,
            "movie",
        )
        async with _unit_session_factory() as session:
            stored = await session.get(BoxSet, body["id"])
            assert json.loads(stored.movies_json)[0]["runtime"] == 152

        (movies / "Philosopher's Stone (2001)").mkdir()
        disc = await _job(
            box_set_id=body["id"],
            content_type=ContentType.MOVIE,
            tmdb_id=672,
            detected_season=None,
            volume_label="HP2",
            state=JobState.RIPPING,
        )
        active = (await client.get("/api/sets/active")).json()["box_set"]
        assert (active["in_library"], active["total"], active["complete"]) == (1, 2, False)
        first, second = active["movies"]
        assert (first["tmdb_id"], first["in_library"], first["library_name"]) == (
            671,
            True,
            "Philosopher's Stone (2001)",
        )
        assert (second["in_library"], [d["job_id"] for d in second["discs"]]) == (False, [disc.id])
        assert second["discs"][0]["outcome"] == "working"

    async def test_hand_picked_list(self, client, env):
        started = await client.post(
            "/api/sets",
            json={
                "kind": "movie",
                "movies": [{"tmdb_id": 672}, {"tmdb_id": 671}, {"tmdb_id": 672}],
            },
        )
        assert started.status_code == 201
        body = started.json()
        assert body["tmdb_id"] is None
        assert body["movie_count"] == 2
        assert body["name"] == "Chamber of Secrets and 1 more"
        detail = (await client.get(f"/api/sets/{body['id']}")).json()
        assert [m["title"] for m in detail["movies"]] == [
            "Chamber of Secrets",
            "Philosopher's Stone",
        ]


@pytest.mark.asyncio
class TestApplyAnyway:
    async def test_applies_the_set_through_re_identify(self, client, env, monkeypatch):
        from app.services.job_manager import job_manager

        calls = []

        async def fake_re_identify(job_id, title, content_type, season=None, tmdb_id=None, **kw):
            calls.append((job_id, title, content_type, season, tmdb_id))

        monkeypatch.setattr(job_manager, "re_identify_job", fake_re_identify)
        set_id = (await client.post("/api/sets", json={"kind": "tv", "tmdb_id": GOT})).json()["id"]
        note = {"set_id": set_id, "outcome": "not_part", "season": 2, "season_source": "label"}
        job = await _job(
            state=JobState.RIPPING,
            tmdb_id=1396,
            detected_title="Breaking Bad",
            box_set_json=json.dumps(note),
        )

        applied = await client.post(f"/api/sets/{set_id}/apply/{job.id}")
        assert applied.status_code == 200
        assert applied.json() == {"job_id": job.id, "season": 2}
        assert calls == [(job.id, "Game of Thrones", "tv", 2, GOT)]
        reloaded = (await client.get(f"/api/jobs/{job.id}")).json()
        assert reloaded["box_set_id"] == set_id
        assert json.loads(reloaded["box_set_json"])["outcome"] == "applied"

    async def test_refused_when_the_disc_is_done_or_the_set_is_not_tv(self, client, env):
        set_id = (await client.post("/api/sets", json={"kind": "tv", "tmdb_id": GOT})).json()["id"]
        done = await _job(state=JobState.COMPLETED)
        assert (await client.post(f"/api/sets/{set_id}/apply/{done.id}")).status_code == 409
        assert (await client.post(f"/api/sets/{set_id}/apply/9999")).status_code == 404
        await client.post(f"/api/sets/{set_id}/finish")
        movie_set = (
            await client.post("/api/sets", json={"kind": "movie", "movies": [{"tmdb_id": 671}]})
        ).json()["id"]
        ripping = await _job(state=JobState.RIPPING)
        assert (await client.post(f"/api/sets/{movie_set}/apply/{ripping.id}")).status_code == 400
