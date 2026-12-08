"""What became of a disc's tracks the earlier times it was ripped.

GET /api/jobs/{id}/titles gives each title ``ripped_before``: the same track
(volume label, source playlist or clip, scanned size) on earlier jobs of the
disc, newest first, with what became of it.
"""

import json

import pytest
from httpx import ASGITransport, AsyncClient

from app.database import get_session
from app.main import app
from app.models import DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from tests.unit.conftest import _unit_session_factory

LABEL = "GOTUHD_S1_D1_B5"


async def _job(label: str = LABEL, state: JobState = JobState.FAILED, **kwargs) -> DiscJob:
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id="/dev/sr0",
            volume_label=label,
            content_type=kwargs.pop("content_type", ContentType.TV),
            state=state,
            **kwargs,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job


async def _title(
    job: DiscJob,
    index: int,
    source: str,
    size: int,
    state: TitleState = TitleState.PENDING,
    duration: int = 3437,
    **kwargs,
) -> DiscTitle:
    async with _unit_session_factory() as session:
        title = DiscTitle(
            job_id=job.id,
            title_index=index,
            source_filename=source,
            file_size_bytes=size,
            duration_seconds=duration,
            state=state,
            **kwargs,
        )
        session.add(title)
        await session.commit()
        await session.refresh(title)
        return title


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


async def _ripped_before(client, job: DiscJob) -> dict[str, list[dict]]:
    response = await client.get(f"/api/jobs/{job.id}/titles")
    assert response.status_code == 200
    return {t["source_filename"]: t["ripped_before"] for t in response.json()}


@pytest.mark.unit
class TestRippedBefore:
    async def test_says_what_became_of_each_track_last_time(self, client):
        first = await _job()
        await _title(
            first, 1, "00802.mpls", 32_265_867_264, TitleState.COMPLETED, matched_episode="S01E03"
        )
        await _title(first, 2, "00801.mpls", 31_150_239_744, TitleState.SKIPPED, duration=3320)
        await _title(
            first,
            4,
            "00800.mpls",
            33_794_291_712,
            TitleState.REVIEW,
            duration=3700,
            match_details=json.dumps({"error": "rip_stalled", "rerip_eligible": True}),
        )
        await _title(
            first,
            0,
            "00020.mpls",
            1_092_096_000,
            TitleState.FAILED,
            duration=158,
            matched_episode="skip",
        )

        again = await _job(state=JobState.RIPPING)
        await _title(again, 1, "00802.mpls", 32_265_867_264)
        await _title(again, 2, "00801.mpls", 31_150_239_744, duration=3320)
        await _title(again, 4, "00800.mpls", 33_794_291_712, duration=3700)
        await _title(again, 0, "00020.mpls", 1_092_096_000, duration=158)

        found = await _ripped_before(client, again)

        assert [(r["job_id"], r["outcome"], r["filed_as"]) for r in found["00802.mpls"]] == [
            (first.id, "filed", "S01E03")
        ]
        assert found["00801.mpls"][0]["outcome"] == "skipped"
        assert found["00800.mpls"][0]["outcome"] == "did_not_rip"
        assert found["00020.mpls"][0]["outcome"] == "discarded"
        assert found["00802.mpls"][0]["created_at"]

    async def test_a_movie_is_named_by_its_file_without_id_tags(self, client):
        first = await _job("A_NEW_HOPE", JobState.COMPLETED, content_type=ContentType.MOVIE)
        await _title(
            first,
            0,
            "00802.mpls",
            55_408_453_632,
            TitleState.COMPLETED,
            duration=7485,
            organized_to="/media/movies/Star Wars (1977) {tmdb-11}/Star Wars (1977) {tmdb-11} {edition-Theatrical}.mkv",
        )
        await _title(
            first,
            1,
            "00804.mpls",
            2_000_000_000,
            TitleState.COMPLETED,
            duration=600,
            is_extra=True,
            organized_to="/media/movies/Star Wars (1977) {tmdb-11}/extras/Deleted Scenes.mkv",
        )
        again = await _job("A_NEW_HOPE", JobState.IDENTIFYING, content_type=ContentType.MOVIE)
        await _title(again, 0, "00802.mpls", 55_408_453_632, duration=7485)
        await _title(again, 1, "00804.mpls", 2_000_000_000, duration=600)

        found = await _ripped_before(client, again)

        assert found["00802.mpls"][0]["outcome"] == "filed"
        assert found["00802.mpls"][0]["filed_as"] == "Star Wars (1977) {edition-Theatrical}"
        assert found["00804.mpls"][0]["outcome"] == "extra"
        assert found["00804.mpls"][0]["filed_as"] == "Deleted Scenes"

    async def test_another_disc_with_the_same_label_and_playlist_is_not_the_same_track(
        self, client
    ):
        """A film's Blu-ray and its 4K disc can share a label and playlist names."""
        bluray = await _job("A_NEW_HOPE", JobState.COMPLETED, content_type=ContentType.MOVIE)
        await _title(bluray, 1, "00800.mpls", 40_174_835_712, TitleState.COMPLETED, duration=7484)
        uhd = await _job("A_NEW_HOPE", JobState.IDENTIFYING, content_type=ContentType.MOVIE)
        await _title(uhd, 4, "00800.mpls", 55_399_440_384, duration=7485)

        assert (await _ripped_before(client, uhd))["00800.mpls"] == []

    async def test_only_earlier_jobs_of_the_same_label_count(self, client):
        other_disc = await _job("GOTUHD_S1_D2_B5", JobState.COMPLETED)
        await _title(
            other_disc,
            1,
            "00802.mpls",
            32_265_867_264,
            TitleState.COMPLETED,
            matched_episode="S01E06",
        )
        current = await _job(state=JobState.RIPPING)
        await _title(current, 1, "00802.mpls", 32_265_867_264)
        later = await _job(state=JobState.FAILED)
        await _title(later, 1, "00802.mpls", 32_265_867_264, TitleState.SKIPPED)

        assert (await _ripped_before(client, current))["00802.mpls"] == []

    async def test_lists_every_earlier_rip_newest_first(self, client):
        cancelled = await _job()
        await _title(
            cancelled, 1, "00802.mpls", 32_265_867_264, TitleState.MATCHED, matched_episode="S01E03"
        )
        waiting = await _job(state=JobState.REVIEW_NEEDED)
        await _title(waiting, 1, "00802.mpls", 32_265_867_264, TitleState.REVIEW)
        current = await _job(state=JobState.RIPPING)
        await _title(current, 1, "00802.mpls", 32_265_867_264)

        found = (await _ripped_before(client, current))["00802.mpls"]

        assert [(r["job_id"], r["outcome"]) for r in found] == [
            (waiting.id, "in_review"),
            (cancelled.id, "unfinished"),
        ]

    async def test_a_placeholder_label_names_no_disc(self, client):
        first = await _job("LOGICAL_VOLUME_ID", JobState.COMPLETED)
        await _title(first, 1, "00800.mpls", 1_000, TitleState.COMPLETED, matched_episode="S01E01")
        again = await _job("LOGICAL_VOLUME_ID", JobState.RIPPING)
        await _title(again, 1, "00800.mpls", 1_000)

        assert (await _ripped_before(client, again))["00800.mpls"] == []

    async def test_a_runtime_that_differs_is_another_track(self, client):
        first = await _job()
        await _title(first, 1, "00802.mpls", 32_265_867_264, TitleState.SKIPPED, duration=3437)
        again = await _job(state=JobState.RIPPING)
        await _title(again, 1, "00802.mpls", 32_265_867_264, duration=3500)

        assert (await _ripped_before(client, again))["00802.mpls"] == []
