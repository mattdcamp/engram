from pathlib import Path

import pytest
from sqlalchemy import text

import app.database as _db
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
from app.services.job_manager import job_manager


def test_skipped_state_exists_and_is_distinct():
    assert TitleState.SKIPPED == "skipped"
    assert TitleState.SKIPPED not in (TitleState.COMPLETED, TitleState.FAILED)


def async_session():
    # Resolve dynamically so the unit conftest's monkeypatch of
    # app.database.async_session (in-memory engine) is honored; a module-level
    # `from app.database import async_session` would bind the real engine and
    # diverge from the session job_manager uses.
    return _db.async_session()


@pytest.fixture(autouse=True)
async def _clean_db():
    await _db.init_db()
    async with async_session() as s:
        await s.execute(text("DELETE FROM disc_titles"))
        await s.execute(text("DELETE FROM disc_jobs"))
        await s.commit()


async def _make_job(state=JobState.RIPPING, title_state=TitleState.PENDING):
    async with async_session() as s:
        job = DiscJob(
            drive_id="Z:",
            volume_label="TEST",
            state=state,
            content_type=ContentType.TV,
            staging_path="/tmp/none",
        )
        s.add(job)
        await s.commit()
        await s.refresh(job)
        title = DiscTitle(
            job_id=job.id, title_index=3, duration_seconds=1200, state=title_state, is_selected=True
        )
        s.add(title)
        # A second, always-active guard title so skipping `title` never leaves the
        # job all-terminal — that would fire job completion (and its terminal-state
        # hooks) inside the skip, an unwanted side effect for these unit tests. The
        # all-skipped completion path is covered directly in test_completion_skipped.
        guard = DiscTitle(
            job_id=job.id,
            title_index=99,
            duration_seconds=1200,
            state=TitleState.PENDING,
            is_selected=True,
        )
        s.add(guard)
        await s.commit()
        await s.refresh(title)
        return job.id, title.id


async def test_skip_rip_pending_title_marks_skipped():
    job_id, title_id = await _make_job(title_state=TitleState.PENDING)
    ok = await job_manager.skip_rip_title(job_id, title_id)
    assert ok is True
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.SKIPPED
        assert t.is_selected is False
    assert 3 in job_manager._extractor._skipped_indices.get(job_id, set())


async def test_skip_rip_rejects_ripping_title():
    job_id, title_id = await _make_job(title_state=TitleState.RIPPING)
    ok = await job_manager.skip_rip_title(job_id, title_id)
    assert ok is False


async def test_unskip_restores_pending():
    job_id, title_id = await _make_job(title_state=TitleState.PENDING)
    await job_manager.skip_rip_title(job_id, title_id)
    ok = await job_manager.unskip_rip_title(job_id, title_id)
    assert ok is True
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.PENDING
        assert t.is_selected is True
    assert 3 not in job_manager._extractor._skipped_indices.get(job_id, set())


async def test_on_title_ripped_deletes_skipped_file(tmp_path):
    job_id, title_id = await _make_job(title_state=TitleState.PENDING)
    await job_manager.skip_rip_title(job_id, title_id)

    fake = tmp_path / "TEST_t03.mkv"
    fake.write_bytes(b"x" * 1024)

    async with async_session() as s:
        title = await s.get(DiscTitle, title_id)
        sorted_titles = [title]

    await job_manager._on_title_ripped(job_id, 1, Path(fake), sorted_titles)

    assert not fake.exists()
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.SKIPPED


async def test_skip_rip_rejects_queued_title():
    # QUEUED means "ripped, on disk, waiting for a matching slot" — the bytes
    # already exist. Offering skip there silently discards a successful rip.
    job_id, title_id = await _make_job(title_state=TitleState.QUEUED)
    ok = await job_manager.skip_rip_title(job_id, title_id)
    assert ok is False
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.QUEUED
        assert t.is_selected is True


async def test_rip_total_drops_a_title_skipped_while_queued():
    """Percentage and ETA are measured against what will still be written."""
    job_id, title_id = await _make_job(title_state=TitleState.PENDING)
    planned = {3: 32_000, 99: 30_000}
    assert await job_manager._wanted_rip_bytes(job_id, planned) == 62_000

    await job_manager.skip_rip_title(job_id, title_id)
    assert await job_manager._wanted_rip_bytes(job_id, planned) == 30_000

    await job_manager.unskip_rip_title(job_id, title_id)
    assert await job_manager._wanted_rip_bytes(job_id, planned) == 62_000


async def test_rip_total_is_untouched_by_a_title_skipped_before_the_rip():
    """Such a title was never in the plan, so there is nothing to take out."""
    job_id, _ = await _make_job(title_state=TitleState.SKIPPED)
    assert await job_manager._wanted_rip_bytes(job_id, {99: 30_000}) == 30_000


async def test_skip_loses_to_a_rip_that_claims_the_title_first(monkeypatch):
    """The rip loop claims the title between the skip's read and its write.

    The skip must report failure and leave the title RIPPING, not overwrite it
    with SKIPPED while the track is being ripped.
    """
    from sqlalchemy import update
    from sqlalchemy.ext.asyncio import AsyncSession

    job_id, title_id = await _make_job(title_state=TitleState.PENDING)
    real_get = AsyncSession.get

    async def get_then_rip(self, entity, ident, *args, **kwargs):
        row = await real_get(self, entity, ident, *args, **kwargs)
        if entity is DiscTitle and ident == title_id:
            monkeypatch.setattr(AsyncSession, "get", real_get)
            async with async_session() as other:
                await other.execute(
                    update(DiscTitle)
                    .where(DiscTitle.id == title_id)
                    .values(state=TitleState.RIPPING)
                )
                await other.commit()
        return row

    monkeypatch.setattr(AsyncSession, "get", get_then_rip)

    assert await job_manager.skip_rip_title(job_id, title_id) is False
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.RIPPING
        assert t.is_selected is True


@pytest.fixture
def running_rip():
    """Make the shared extractor look like a per-title rip is under way for a job."""
    ext = job_manager._extractor
    started: list[int] = []

    def start(job_id: int, queued: set[int]) -> None:
        ext._eject_preparers[job_id] = lambda: None
        ext._queued_commands[job_id] = set(queued)
        started.append(job_id)

    yield start
    for job_id in started:
        ext._eject_preparers.pop(job_id, None)
        ext._queued_commands.pop(job_id, None)
        ext._skipped_indices.pop(job_id, None)


async def _skip_directly(title_id: int, details: dict) -> None:
    import json

    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        t.state = TitleState.SKIPPED
        t.is_selected = False
        t.match_details = json.dumps(details)
        s.add(t)
        await s.commit()


async def _state_of(title_id: int) -> TitleState:
    async with async_session() as s:
        return (await s.get(DiscTitle, title_id)).state


async def test_a_skip_made_while_ripping_says_so():
    import json

    job_id, title_id = await _make_job(title_state=TitleState.PENDING)
    await job_manager.skip_rip_title(job_id, title_id)
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert json.loads(t.match_details) == {
            "reason": "Skipped by user",
            "skipped": True,
            "during_rip": True,
        }


async def test_a_skip_made_before_the_rip_does_not():
    import json

    job_id, title_id = await _make_job(state=JobState.IDENTIFYING)
    await job_manager.skip_rip_title(job_id, title_id)
    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert json.loads(t.match_details) == {"reason": "Skipped by user", "skipped": True}


async def test_unskip_is_refused_for_a_title_the_running_rip_was_never_given(running_rip):
    # Skipped before the rip (by Engram or the user), so the rip has no command
    # for it. Back in PENDING it would have no file at the end and fail.
    job_id, title_id = await _make_job()
    await _skip_directly(title_id, {"auto_skipped": True, "reason": "Too short"})
    running_rip(job_id, queued={99})

    assert await job_manager.unskip_rip_title(job_id, title_id) is False
    assert await _state_of(title_id) == TitleState.SKIPPED


async def test_unskip_is_refused_once_the_rip_has_passed_the_title(running_rip):
    job_id, title_id = await _make_job()
    running_rip(job_id, queued={3, 99})
    await job_manager.skip_rip_title(job_id, title_id)
    # The rip loop reached title 3, saw the skip and moved on.
    job_manager._extractor._queued_commands[job_id].discard(3)

    assert await job_manager.unskip_rip_title(job_id, title_id) is False
    assert await _state_of(title_id) == TitleState.SKIPPED


async def test_unskip_works_while_the_title_is_still_waiting_in_the_rip(running_rip):
    job_id, title_id = await _make_job()
    running_rip(job_id, queued={3, 99})
    await job_manager.skip_rip_title(job_id, title_id)

    assert await job_manager.unskip_rip_title(job_id, title_id) is True
    assert await _state_of(title_id) == TitleState.PENDING


@pytest.mark.parametrize("state", [JobState.MATCHING, JobState.ORGANIZING])
async def test_unskip_is_refused_after_the_rip(state):
    job_id, title_id = await _make_job(state=state)
    await _skip_directly(title_id, {"auto_skipped": True})

    assert await job_manager.unskip_rip_title(job_id, title_id) is False
    assert await _state_of(title_id) == TitleState.SKIPPED


async def test_unskip_in_review_depends_on_whether_the_disc_was_ripped():
    # Before the rip (held, or a question asked first): every title is still
    # PENDING or SKIPPED, and the rip will read the rows when it starts.
    job_id, title_id = await _make_job(state=JobState.REVIEW_NEEDED)
    await _skip_directly(title_id, {"auto_skipped": True})
    assert await job_manager.unskip_rip_title(job_id, title_id) is True

    # After the rip: another title was ripped, so nothing would rip this one.
    job_id, title_id = await _make_job(state=JobState.REVIEW_NEEDED)
    await _skip_directly(title_id, {"auto_skipped": True})
    async with async_session() as s:
        from sqlmodel import select

        guard = (
            await s.execute(
                select(DiscTitle).where(DiscTitle.job_id == job_id, DiscTitle.title_index == 99)
            )
        ).scalar_one()
        guard.state = TitleState.MATCHED
        guard.output_filename = "TEST_t99.mkv"
        s.add(guard)
        await s.commit()
    assert await job_manager.unskip_rip_title(job_id, title_id) is False
    assert await _state_of(title_id) == TitleState.SKIPPED
