"""Where a review decision would file each track (app.services.destination_preview)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.core import track_preview as tp
from app.core.media_compare import MediaFacts
from app.database import get_session
from app.main import app
from app.models.disc_job import ContentType, JobState, TitleState
from app.services import history_edits as he
from app.services import media_probe
from app.services.destination_preview import (
    Decision,
    add_comparisons,
    preview_destinations,
    stored_rip_facts,
)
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


@pytest.fixture(autouse=True)
def no_real_subprocess(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("a test tried to run a real process")

    monkeypatch.setattr(subprocess, "run", refuse)
    monkeypatch.setattr(subprocess, "Popen", refuse)


def _probe_json(width, height, duration) -> bytes:
    return json.dumps(
        {
            "format": {"duration": str(duration)},
            "streams": [
                {"codec_type": "video", "codec_name": "h264", "width": width, "height": height},
                {"codec_type": "audio", "codec_name": "ac3", "channels": 6},
            ],
        }
    ).encode()


def _stub_probe(monkeypatch, runner):
    """A prober with a stub in place of ffprobe, found at a made-up path."""
    import app.api.preview_routes as pr

    async def tools():
        return tp.Tools(ffmpeg=None, ffprobe="ffprobe-stub")

    monkeypatch.setattr(pr, "_tools", tools)
    monkeypatch.setattr(media_probe, "default_prober", media_probe.MediaProber(runner))


def _fake_probe(facts, pending=()):
    asked = []

    def probe(paths):
        asked.append(list(paths))
        return {p: f for p, f in facts.items() if p in paths}, set(pending)

    return probe, asked


class TestComparisons:
    def _found(self, roots):  # noqa: F811
        info = _tv_job([_track(1, 0, None, filed=False), _track(2, 1, None, filed=False)])
        return preview_destinations(
            info,
            {1: "/staging/t00.mkv", 2: "/staging/t01.mkv"},
            [Decision(1, "S01E01"), Decision(2, "S01E02")],
            roots,
        )

    def test_only_tracks_already_there_are_compared(self, roots):  # noqa: F811
        library = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E01.mp4")
        rip = Path("/staging/t00.mkv")
        probe, asked = _fake_probe(
            {
                library: MediaFacts(size_bytes=5, resolution="720p", probed=True),
                rip: MediaFacts(size_bytes=9, resolution="1080p", probed=True),
            }
        )
        found = add_comparisons(self._found(roots), {1: str(rip), 2: "/staging/t01.mkv"}, {}, probe)
        one, two = found
        # The library copy is found whatever its container, and read before the rip.
        assert asked == [[library, rip]]
        assert one.comparison is not None and one.comparison.verdict == "better"
        assert two.comparison is None

    def test_stored_facts_fill_what_the_rip_file_did_not_say(self, roots):  # noqa: F811
        library = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E01.mkv")
        probe, _ = _fake_probe({library: MediaFacts(size_bytes=5, duration_seconds=2600.0)})
        stored = {1: stored_rip_facts(1000, 2590, "Unknown")}
        found = add_comparisons(self._found(roots), {1: "/staging/t00.mkv"}, stored, probe)
        rip = found[0].comparison.rip
        assert rip.size_bytes == 1000 and rip.duration_seconds == 2590.0
        assert rip.resolution is None  # "Unknown" is not a label worth comparing

    def test_a_file_left_for_later_marks_the_comparison_incomplete(self, roots):  # noqa: F811
        library = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E01.mkv")
        probe, _ = _fake_probe({}, pending=[library])
        found = add_comparisons(self._found(roots), {1: "/staging/t00.mkv"}, {}, probe)
        assert found[0].comparison.complete is False

    def test_a_probe_that_raises_never_fails_the_preview(self, roots):  # noqa: F811
        _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E01.mkv")

        def boom(paths):
            raise RuntimeError("nope")

        found = add_comparisons(
            self._found(roots), {}, {1: stored_rip_facts(10, 60, "1080p")}, boom
        )
        assert found[0].exists and found[0].comparison is not None
        assert found[0].comparison.complete is False
        assert found[0].comparison.verdict is None

    def test_a_movie_already_there_is_compared_too(self, roots):  # noqa: F811
        library = _write(roots.movies / "Blade Runner (1982)" / "Blade Runner (1982).mkv")
        info = _movie_job([_track(1, 0, None, filed=False)])
        found = preview_destinations(info, {1: "/staging/t00.mkv"}, [Decision(1)], roots)
        probe, _ = _fake_probe({library: MediaFacts(duration_seconds=7000.0, size_bytes=5)})
        stored = {1: stored_rip_facts(10, 7800, "1080p")}
        compared = add_comparisons(found, {1: "/staging/t00.mkv"}, stored, probe)
        assert compared[0].comparison.verdict == "different"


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
            "comparison": None,
        }

    async def test_a_file_already_there_is_compared_with_the_rip(
        self, client, tmp_path, monkeypatch
    ):
        await _config(tmp_path)
        job = await _job(state=JobState.REVIEW_NEEDED, content_type=ContentType.TV)
        rip = _write(tmp_path / "staging" / "t00.mkv", "rip-bytes")
        title = await _title(
            job.id,
            title_index=0,
            state=TitleState.REVIEW,
            output_filename=str(rip),
            video_resolution="1080p",
        )
        library = _write(tmp_path / "tv" / "Firefly" / "Season 01" / "Firefly - S01E01.mkv")
        answers = {
            str(library): _probe_json(1280, 720, 2600.0),
            str(rip): _probe_json(1920, 1080, 2601.0),
        }
        _stub_probe(monkeypatch, lambda args, timeout: (0, answers[args[-1]]))

        response = await client.post(
            f"/api/jobs/{job.id}/review/destinations",
            json={"decisions": [{"title_id": title.id, "episode_code": "S01E01"}]},
        )

        assert response.status_code == 200
        found = response.json()["destinations"][0]
        assert found["exists"] is True
        comparison = found["comparison"]
        assert comparison["verdict"] == "better" and comparison["basis"] == "resolution"
        assert comparison["complete"] is True
        assert comparison["library"]["resolution"] == "720p"
        assert comparison["library"]["size_bytes"] == len("video")
        assert comparison["rip"]["resolution"] == "1080p"
        assert comparison["rip"]["video_codec"] == "h264"
        assert comparison["rip"]["audio_tracks"] == 1
        assert "resolution" in comparison["differences"]

    async def test_a_probe_that_fails_still_answers_with_size_and_time(
        self, client, tmp_path, monkeypatch
    ):
        await _config(tmp_path)
        job = await _job(state=JobState.REVIEW_NEEDED, content_type=ContentType.TV)
        title = await _title(job.id, title_index=0, state=TitleState.REVIEW)
        _write(tmp_path / "tv" / "Firefly" / "Season 01" / "Firefly - S01E01.mkv")

        def broken(args, timeout):
            raise OSError("ffprobe vanished")

        _stub_probe(monkeypatch, broken)

        response = await client.post(
            f"/api/jobs/{job.id}/review/destinations",
            json={"decisions": [{"title_id": title.id, "episode_code": "S01E01"}]},
        )

        assert response.status_code == 200
        comparison = response.json()["destinations"][0]["comparison"]
        assert comparison["library"]["size_bytes"] == len("video")
        assert comparison["library"]["modified_at"]
        assert comparison["library"]["probed"] is False
        assert comparison["library"]["resolution"] is None
        # The rip has no staged file: the job's stored facts stand in.
        assert comparison["rip"]["duration_seconds"] == 2600
        assert comparison["rip"]["size_bytes"] == 1000

    async def test_unknown_disc(self, client):
        response = await client.post("/api/jobs/999/review/destinations", json={"decisions": []})
        assert response.status_code == 404
