"""Where a review decision would file each track (app.services.destination_preview)."""

from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient

from app.database import get_session
from app.main import app
from app.models.disc_job import ContentType, JobState, TitleState
from app.services import history_edits as he
from app.services.destination_preview import Decision, preview_destinations
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_history_edits import (
    CFG,
    _movie_job,
    _track,
    _tv_job,
    _write,
    roots,  # noqa: F401 (pytest fixture)
)
from tests.unit.test_history_routes import _config, _job, _title


def _preview(info, decisions, roots, sources=None):  # noqa: F811
    found = preview_destinations(info, sources or {}, decisions, roots)
    return {d.title_id: d for d in found}


class TestTv:
    def test_an_episode_goes_under_the_show_and_season(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 0, None, filed=False)])
        found = _preview(info, [Decision(1, "S01E03")], roots)[1]
        assert found.relative_path == "Firefly/Season 01/Firefly - S01E03.mkv"
        assert found.path == str(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        assert not found.exists and not found.is_folder and found.problem is None

    def test_says_when_a_file_is_already_there_whatever_its_container(self, roots):  # noqa: F811
        _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mp4")
        info = _tv_job([_track(1, 0, None, filed=False)])
        assert _preview(info, [Decision(1, "S01E03")], roots)[1].exists

    def test_the_staged_files_container_is_kept(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 0, None, filed=False)])
        found = _preview(info, [Decision(1, "S01E03")], roots, {1: "/staging/job/t00.mp4"})[1]
        assert found.relative_path.endswith("Firefly - S01E03.mp4")

    def test_an_extra_is_named_by_disc_and_track(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 4, None, filed=False)])
        found = _preview(info, [Decision(1, "extra")], roots)[1]
        assert found.relative_path.startswith("Firefly/Season 01/")
        assert "Extra t04" in found.relative_path

    def test_a_discarded_track_goes_nowhere(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 0, None, filed=False)])
        found = _preview(info, [Decision(1, "skip")], roots)[1]
        assert found.path is None and found.problem is None

    def test_problems_are_said_in_words(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 0, None, filed=False), _track(2, 1, None, filed=False)])
        found = _preview(info, [Decision(1, "nonsense"), Decision(2, None)], roots)
        assert found[1].problem == "nonsense is not an episode code."
        assert found[2].problem == "No episode chosen yet."
        no_library = he.Roots(tv=None, movies=roots.movies, cfg=CFG)
        assert _preview(info, [Decision(1, "S01E01")], no_library)[1].problem == (
            "The TV library folder is not set."
        )

    def test_a_track_of_another_disc_is_left_out(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 0, None, filed=False)])
        assert _preview(info, [Decision(99, "S01E01")], roots) == {}


class TestMovie:
    def test_the_feature_goes_in_the_movies_folder(self, roots):  # noqa: F811
        info = _movie_job([_track(1, 0, None, filed=False)])
        found = _preview(info, [Decision(1)], roots)[1]
        assert found.relative_path == "Blade Runner (1982)/Blade Runner (1982).mkv"

    def test_an_edition_is_in_the_file_name(self, roots):  # noqa: F811
        info = _movie_job([_track(1, 0, None, filed=False)])
        found = _preview(info, [Decision(1, None, "Final Cut")], roots)[1]
        assert found.relative_path == (
            "Blade Runner (1982)/Blade Runner (1982) {edition-Final Cut}.mkv"
        )

    def test_an_extra_names_the_folder_it_goes_into(self, roots):  # noqa: F811
        info = _movie_job([_track(2, 1, None, filed=False)])
        found = _preview(info, [Decision(2, "extra")], roots)[2]
        assert found.is_folder
        assert found.relative_path == "Blade Runner (1982)/Extras"


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


@pytest.mark.asyncio
class TestEndpoint:
    async def test_previews_the_decisions_sent(self, client, tmp_path):
        await _config(tmp_path)
        job = await _job(state=JobState.REVIEW_NEEDED, content_type=ContentType.TV)
        first = await _title(job.id, title_index=0, state=TitleState.REVIEW)
        second = await _title(job.id, title_index=1, state=TitleState.REVIEW)

        response = await client.post(
            f"/api/jobs/{job.id}/review/destinations",
            json={
                "decisions": [
                    {"title_id": first.id, "episode_code": "S01E01"},
                    {"title_id": second.id, "episode_code": "skip"},
                ]
            },
        )

        assert response.status_code == 200
        one, two = response.json()["destinations"]
        assert one["title_id"] == first.id
        assert one["relative_path"].endswith("S01E01.mkv")
        assert one["path"].startswith(str(tmp_path / "tv"))
        assert one["exists"] is False
        assert two == {
            "title_id": second.id,
            "path": None,
            "relative_path": None,
            "is_folder": False,
            "exists": False,
            "problem": None,
        }

    async def test_unknown_disc(self, client):
        response = await client.post("/api/jobs/999/review/destinations", json={"decisions": []})
        assert response.status_code == 404
