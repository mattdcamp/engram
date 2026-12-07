"""Hold before rip: a scanned disc waits for Start rip instead of ripping at once.

MakeMKV cannot drop a title from a pass that has begun, so the moment to choose
tracks is between the scan and the rip. With the ``hold_before_rip`` setting on,
identification parks the disc in the pre-rip review state the existing Start rip
already resumes from. Off (the default), nothing changes.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import text
from sqlmodel import select

import app.database as _db
from app.api.websocket import manager as ws_manager
from app.models.app_config import AppConfig
from app.models.disc_job import (
    ContentType,
    DiscJob,
    DiscTitle,
    JobState,
    TitleState,
    start_rip_refusal,
)
from app.services import config_service
from app.services.identification_coordinator import RIP_HOLD_REASON
from app.services.job_manager import NOTHING_TO_RIP_MESSAGE, job_manager
from tests.unit.conftest import _unit_session_factory


def async_session():
    # Resolved at call time so the unit conftest's in-memory engine is used.
    return _db.async_session()


@pytest.fixture(autouse=True)
async def _clean_state():
    await _db.init_db()
    async with async_session() as s:
        await s.execute(text("DELETE FROM disc_titles"))
        await s.execute(text("DELETE FROM disc_jobs"))
        await s.commit()


@pytest.fixture
def setting(monkeypatch):
    """The settings the hand-off reads. ``hold_before_rip`` starts off, as it ships."""
    cfg = SimpleNamespace(hold_before_rip=False)

    async def fake_get_config():
        return cfg

    monkeypatch.setattr(config_service, "get_config", fake_get_config)
    return cfg


@pytest.fixture
def phases(monkeypatch, setting):
    """The rip and backup phases, replaced so a hand-off can be observed."""
    coordinator = job_manager._identification
    # The unit conftest does not cover this module's session, and the hold
    # opens one: without this it would read the real database.
    monkeypatch.setattr(
        "app.services.identification_coordinator.async_session", _unit_session_factory
    )
    run_ripping, run_backup = AsyncMock(), AsyncMock()
    monkeypatch.setattr(coordinator, "_run_ripping", run_ripping)
    monkeypatch.setattr(coordinator, "_run_backup", run_backup)
    return coordinator, run_ripping, run_backup


async def _held_job(**kwargs) -> int:
    """A disc already parked by the hold: one track to rip, one skipped."""
    return await _make_job(state=JobState.REVIEW_NEEDED, review_reason=RIP_HOLD_REASON, **kwargs)


async def _title_ids(job_id: int) -> dict[TitleState, int]:
    async with async_session() as s:
        rows = (await s.execute(select(DiscTitle).where(DiscTitle.job_id == job_id))).scalars()
        return {t.state: t.id for t in rows}


async def _make_job(*, state=JobState.RIPPING, drive_id="/dev/sr0", review_reason=None) -> int:
    async with async_session() as s:
        job = DiscJob(
            drive_id=drive_id,
            volume_label="TEST",
            state=state,
            content_type=ContentType.TV,
            staging_path="/tmp/none",
            review_reason=review_reason,
        )
        s.add(job)
        await s.commit()
        await s.refresh(job)
        for index, title_state in enumerate([TitleState.PENDING, TitleState.SKIPPED]):
            s.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=index,
                    duration_seconds=1200,
                    state=title_state,
                    is_selected=title_state == TitleState.PENDING,
                )
            )
        await s.commit()
        return job.id


async def _job(job_id: int) -> DiscJob:
    async with async_session() as s:
        return await s.get(DiscJob, job_id)


def test_the_setting_ships_off():
    assert AppConfig().hold_before_rip is False


class TestHandOff:
    async def test_with_the_setting_off_the_disc_rips_at_once(self, phases):
        coordinator, run_ripping, run_backup = phases
        job_id = await _make_job()

        await coordinator._hand_off_after_identify(job_id, JobState.RIPPING)

        run_ripping.assert_awaited_once_with(job_id)
        run_backup.assert_not_awaited()
        assert (await _job(job_id)).state == JobState.RIPPING

    async def test_a_config_without_the_setting_means_off(self, phases, setting):
        coordinator, run_ripping, _ = phases
        del setting.hold_before_rip
        job_id = await _make_job()

        await coordinator._hand_off_after_identify(job_id, JobState.RIPPING)

        run_ripping.assert_awaited_once_with(job_id)

    async def test_with_the_setting_on_the_disc_waits_for_start_rip(
        self, phases, setting, monkeypatch
    ):
        coordinator, run_ripping, run_backup = phases
        broadcast = AsyncMock()
        monkeypatch.setattr(
            "app.services.identification_coordinator.ws_manager.broadcast_job_update", broadcast
        )
        setting.hold_before_rip = True
        job_id = await _make_job()

        await coordinator._hand_off_after_identify(job_id, JobState.RIPPING)

        run_ripping.assert_not_awaited()
        run_backup.assert_not_awaited()
        job = await _job(job_id)
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == RIP_HOLD_REASON
        # The reason is what tells the dashboard this review is a hold, so it
        # has to travel with the state change.
        broadcast.assert_awaited_once()
        assert broadcast.await_args.args[:2] == (job_id, JobState.REVIEW_NEEDED.value)
        assert broadcast.await_args.kwargs["review_reason"] == RIP_HOLD_REASON

    async def test_the_hold_comes_before_a_backup_too(self, phases, setting):
        # With backups on the disc would be copied first. Held, it does neither;
        # Start rip then backs it up, as start_ripping always did.
        coordinator, run_ripping, run_backup = phases
        setting.hold_before_rip = True
        job_id = await _make_job(state=JobState.BACKING_UP)

        await coordinator._hand_off_after_identify(job_id, JobState.BACKING_UP)

        run_backup.assert_not_awaited()
        run_ripping.assert_not_awaited()
        assert (await _job(job_id)).state == JobState.REVIEW_NEEDED

    @pytest.mark.parametrize("drive_id", ["import", "staging"])
    async def test_a_job_with_no_disc_in_a_drive_is_never_held(self, phases, setting, drive_id):
        coordinator, run_ripping, _ = phases
        setting.hold_before_rip = True
        job_id = await _make_job(drive_id=drive_id)

        await coordinator._hand_off_after_identify(job_id, JobState.RIPPING)

        run_ripping.assert_awaited_once_with(job_id)
        assert (await _job(job_id)).state == JobState.RIPPING

    async def test_a_held_disc_passes_the_start_rip_guard(self, phases, setting):
        # The whole point of parking here: POST /start must accept the job.
        coordinator, _, _ = phases
        setting.hold_before_rip = True
        job_id = await _make_job()
        await coordinator._hand_off_after_identify(job_id, JobState.RIPPING)

        async with async_session() as s:
            job = await s.get(DiscJob, job_id)
            titles = (
                (await s.execute(select(DiscTitle).where(DiscTitle.job_id == job_id)))
                .scalars()
                .all()
            )
            assert len(titles) == 2
            assert start_rip_refusal(job, titles) is None


class TestStartingAHeldRip:
    async def test_start_clears_the_hold_reason(self, monkeypatch):
        # Left behind, a review after the rip would still read "Holding before
        # the rip".
        monkeypatch.setattr(job_manager, "_run_ripping", AsyncMock())
        monkeypatch.setattr("app.services.config_service.get_config", AsyncMock(return_value=None))
        job_id = await _make_job(state=JobState.REVIEW_NEEDED, review_reason=RIP_HOLD_REASON)

        await job_manager.start_ripping(job_id)
        task = job_manager._active_jobs.pop(job_id)
        await task

        job = await _job(job_id)
        assert job.state == JobState.RIPPING
        assert job.review_reason is None

    async def test_start_keeps_any_other_review_reason(self, monkeypatch):
        monkeypatch.setattr(job_manager, "_run_ripping", AsyncMock())
        monkeypatch.setattr("app.services.config_service.get_config", AsyncMock(return_value=None))
        job_id = await _make_job(state=JobState.REVIEW_NEEDED, review_reason="Movie or TV?")

        await job_manager.start_ripping(job_id)
        await job_manager._active_jobs.pop(job_id)

        assert (await _job(job_id)).review_reason == "Movie or TV?"

    async def test_start_tells_the_dashboard_the_hold_is_over(self, monkeypatch):
        # State broadcasts carry no reason. Without one here the card would keep
        # "Holding before the rip" until its next full refresh.
        monkeypatch.setattr(job_manager, "_run_ripping", AsyncMock())
        monkeypatch.setattr("app.services.config_service.get_config", AsyncMock(return_value=None))
        broadcast = AsyncMock()
        monkeypatch.setattr(ws_manager, "broadcast_job_update", broadcast)
        job_id = await _held_job()

        await job_manager.start_ripping(job_id)
        await job_manager._active_jobs.pop(job_id)

        broadcast.assert_awaited_once_with(job_id, JobState.RIPPING.value, review_reason="")

    async def test_start_is_refused_with_every_track_skipped(self, monkeypatch):
        # The rip reads "nothing selected" as "rip everything", which is the
        # opposite of what skipping every track asked for.
        run_ripping = AsyncMock()
        monkeypatch.setattr(job_manager, "_run_ripping", run_ripping)
        monkeypatch.setattr("app.services.config_service.get_config", AsyncMock(return_value=None))
        job_id = await _held_job()
        await job_manager.skip_rip_title(job_id, (await _title_ids(job_id))[TitleState.PENDING])

        with pytest.raises(ValueError, match="nothing to rip") as refusal:
            await job_manager.start_ripping(job_id)

        assert str(refusal.value) == NOTHING_TO_RIP_MESSAGE
        run_ripping.assert_not_called()
        job = await _job(job_id)
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == RIP_HOLD_REASON


class TestSkippingOnAHeldDisc:
    async def test_skipping_the_last_track_does_not_finish_the_job(self):
        # Nothing has been ripped. A finished job could not be started, and
        # un-skipping would leave a track to rip in it.
        job_id = await _held_job()
        pending_id = (await _title_ids(job_id))[TitleState.PENDING]

        assert await job_manager.skip_rip_title(job_id, pending_id) is True

        job = await _job(job_id)
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == RIP_HOLD_REASON

        assert await job_manager.unskip_rip_title(job_id, pending_id) is True
        async with async_session() as s:
            assert (await s.get(DiscTitle, pending_id)).state == TitleState.PENDING
        assert (await _job(job_id)).state == JobState.REVIEW_NEEDED

    async def test_a_skip_before_the_rip_is_not_registered_with_the_rip_loop(self, monkeypatch):
        # The rip is never given a title skipped before it starts. An entry in
        # the loop's live skip-set would be keyed by the scan's title number,
        # which a backup re-scan can hand to a track that is wanted.
        register = MagicMock()
        monkeypatch.setattr(job_manager._extractor, "skip_title_index", register)
        job_id = await _held_job()

        await job_manager.skip_rip_title(job_id, (await _title_ids(job_id))[TitleState.PENDING])

        register.assert_not_called()

    async def test_a_skip_during_the_rip_is_registered_with_the_rip_loop(self, monkeypatch):
        register = MagicMock()
        monkeypatch.setattr(job_manager._extractor, "skip_title_index", register)
        job_id = await _make_job(state=JobState.RIPPING)

        await job_manager.skip_rip_title(job_id, (await _title_ids(job_id))[TitleState.PENDING])

        register.assert_called_once_with(job_id, 0)

    async def test_skipping_the_last_track_of_a_running_rip_still_finishes_it(self):
        # The guard is for a held disc only.
        job_id = await _make_job(state=JobState.RIPPING)
        pending_id = (await _title_ids(job_id))[TitleState.PENDING]

        assert await job_manager.skip_rip_title(job_id, pending_id) is True

        assert (await _job(job_id)).state == JobState.COMPLETED


class TestDiscRemovedWhileHeld:
    async def test_the_held_job_is_cancelled(self):
        # Start rip would otherwise rip whatever disc is put in next under this
        # job's identity.
        job_id = await _held_job()

        await job_manager._cancel_jobs_for_drive("/dev/sr0")

        assert (await _job(job_id)).state == JobState.FAILED

    async def test_a_held_job_on_another_drive_is_left_alone(self):
        job_id = await _held_job(drive_id="/dev/sr1")

        await job_manager._cancel_jobs_for_drive("/dev/sr0")

        assert (await _job(job_id)).state == JobState.REVIEW_NEEDED

    async def test_any_other_review_is_left_alone(self):
        # A review after the rip no longer needs the disc.
        job_id = await _make_job(state=JobState.REVIEW_NEEDED, review_reason="Movie or TV?")

        await job_manager._cancel_jobs_for_drive("/dev/sr0")

        assert (await _job(job_id)).state == JobState.REVIEW_NEEDED
