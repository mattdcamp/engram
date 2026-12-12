"""The v2 dashboard's extra reads: free space, repeat discs, rips that won't fit.

GET /api/storage reports free space on staging and the libraries.
GET /api/dashboard/discs says, for every disc on the dashboard, whether it
was ripped before (and what became of it) and whether the rest will fit.
"""

from datetime import UTC, datetime

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import dashboard_routes, storage_routes
from app.api.storage_routes import Usage, describe_storage, volume_usage
from app.database import get_session
from app.main import app
from app.models import DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from tests.unit.conftest import _unit_session_factory

LABEL = "BLADE_RUNNER"
GB = 1_000_000_000


async def _job(state: JobState, label: str = LABEL, **kwargs) -> DiscJob:
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id="E:",
            volume_label=label,
            content_type=kwargs.pop("content_type", ContentType.MOVIE),
            state=state,
            **kwargs,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job


async def _title(job: DiscJob, index: int, source: str, size: int, state: TitleState, **kw):
    async with _unit_session_factory() as session:
        title = DiscTitle(
            job_id=job.id,
            title_index=index,
            source_filename=source,
            file_size_bytes=size,
            duration_seconds=kw.pop("duration", 7000),
            state=state,
            **kw,
        )
        session.add(title)
        await session.commit()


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
def paths(monkeypatch):
    """Configured folders and the space measured at each, without touching disks."""
    configured = {"staging": "/staging", "movies": "/movies", "tv": "/tv"}
    space: dict[str, Usage | None] = {
        "/staging": Usage(free_bytes=50 * GB, total_bytes=100 * GB, device=1),
        "/movies": Usage(free_bytes=500 * GB, total_bytes=1000 * GB, device=2),
        "/tv": Usage(free_bytes=500 * GB, total_bytes=1000 * GB, device=2),
    }

    async def fake_paths():
        return dict(configured)

    def fake_usage(path):
        return space.get(path)

    monkeypatch.setattr(storage_routes, "configured_paths", fake_paths)
    monkeypatch.setattr(dashboard_routes, "configured_paths", fake_paths)
    monkeypatch.setattr(storage_routes, "volume_usage", fake_usage)
    monkeypatch.setattr(dashboard_routes, "volume_usage", fake_usage)
    return space


@pytest.mark.unit
class TestStorage:
    def test_measures_a_real_folder(self, tmp_path):
        usage = volume_usage(str(tmp_path))
        assert usage is not None
        assert 0 <= usage.free_bytes <= usage.total_bytes

    def test_a_missing_folder_is_measured_where_it_will_be_made(self, tmp_path):
        assert volume_usage(str(tmp_path / "not" / "yet")) == volume_usage(str(tmp_path))

    def test_an_unset_folder_has_no_figure(self):
        assert volume_usage("") is None
        [volume] = describe_storage({"staging": ""})
        assert volume.configured is False
        assert volume.free_bytes is None

    def test_folders_on_one_volume_say_so(self, tmp_path):
        (tmp_path / "a").mkdir()
        (tmp_path / "b").mkdir()
        staging, movies = describe_storage(
            {"staging": str(tmp_path / "a"), "movies": str(tmp_path / "b")}
        )
        assert staging.same_volume_as is None
        assert movies.same_volume_as == "staging"

    async def test_endpoint_reports_each_role_without_paths(self, client, paths):
        response = await client.get("/api/storage")
        assert response.status_code == 200
        volumes = response.json()["volumes"]
        assert [v["role"] for v in volumes] == ["staging", "movies", "tv"]
        assert volumes[0]["free_bytes"] == 50 * GB
        assert volumes[2]["same_volume_as"] == "movies"
        assert "/staging" not in response.text


@pytest.mark.unit
class TestRepeatDisc:
    async def test_a_disc_ripped_before_says_when_and_what_it_was_filed_as(self, client, paths):
        first = await _job(
            JobState.COMPLETED,
            tmdb_name="Blade Runner",
            tmdb_year=1982,
            completed_at=datetime(2026, 12, 3, 20, 0, tzinfo=UTC),
        )
        await _title(first, 0, "00800.mpls", 30 * GB, TitleState.COMPLETED, organized_to="x.mkv")
        await _title(first, 1, "00801.mpls", 2 * GB, TitleState.SKIPPED, duration=900)

        again = await _job(JobState.RIPPING)
        await _title(again, 0, "00800.mpls", 30 * GB, TitleState.PENDING)
        await _title(again, 1, "00801.mpls", 2 * GB, TitleState.PENDING, duration=900)
        await _title(again, 2, "00802.mpls", 1 * GB, TitleState.PENDING, duration=600)

        response = await client.get("/api/dashboard/discs")
        assert response.status_code == 200
        summaries = {s["job_id"]: s for s in response.json()}
        repeat = summaries[again.id]["repeat"]
        assert repeat["earlier_job_id"] == first.id
        assert repeat["earlier_name"] == "Blade Runner (1982)"
        assert repeat["earlier_at"].startswith("2026-12-03")
        assert repeat["earlier_state"] == "completed"
        assert repeat["tracks_in_library"] == 1
        assert repeat["tracks_seen_before"] == 2
        assert repeat["total_tracks"] == 3
        assert summaries[first.id]["repeat"] is None

    async def test_a_new_disc_has_no_repeat_note(self, client, paths):
        job = await _job(JobState.RIPPING, label="SOMETHING_ELSE")
        await _title(job, 0, "00800.mpls", 30 * GB, TitleState.PENDING)
        [summary] = (await client.get("/api/dashboard/discs")).json()
        assert summary["repeat"] is None

    async def test_cleared_jobs_are_left_out(self, client, paths):
        await _job(JobState.COMPLETED, cleared_at=datetime.now(UTC))
        assert (await client.get("/api/dashboard/discs")).json() == []


@pytest.mark.unit
class TestSpace:
    async def test_warns_when_the_rest_of_the_rip_wont_fit_in_staging(self, client, paths):
        job = await _job(JobState.RIPPING, label="BIG_DISC")
        await _title(job, 0, "00800.mpls", 40 * GB, TitleState.RIPPING)
        await _title(job, 1, "00801.mpls", 20 * GB, TitleState.PENDING)
        await _title(job, 2, "00802.mpls", 99 * GB, TitleState.MATCHING)

        [summary] = (await client.get("/api/dashboard/discs")).json()
        assert summary["bytes_to_rip"] == 60 * GB
        assert summary["space_warning"] == {
            "role": "staging",
            "needed_bytes": 60 * GB,
            "free_bytes": 50 * GB,
        }

    async def test_warns_when_filing_wont_fit_in_a_separate_library(self, client, paths):
        paths["/movies"] = Usage(free_bytes=10 * GB, total_bytes=1000 * GB, device=2)
        job = await _job(JobState.MATCHING, label="MOVIE")
        await _title(job, 0, "00800.mpls", 30 * GB, TitleState.MATCHED)

        [summary] = (await client.get("/api/dashboard/discs")).json()
        assert summary["space_warning"]["role"] == "movies"

    async def test_no_warning_when_it_fits_or_the_library_shares_staging(self, client, paths):
        paths["/movies"] = Usage(free_bytes=10 * GB, total_bytes=1000 * GB, device=1)
        job = await _job(JobState.RIPPING, label="FITS")
        await _title(job, 0, "00800.mpls", 30 * GB, TitleState.PENDING)

        [summary] = (await client.get("/api/dashboard/discs")).json()
        assert summary["space_warning"] is None

    async def test_finished_discs_get_no_space_note(self, client, paths):
        job = await _job(JobState.COMPLETED, label="DONE")
        await _title(job, 0, "00800.mpls", 300 * GB, TitleState.COMPLETED)
        [summary] = (await client.get("/api/dashboard/discs")).json()
        assert summary["bytes_to_rip"] == 0
        assert summary["space_warning"] is None
