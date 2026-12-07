"""Stopping the title being ripped, from the job manager and the API.

``skip_rip_title`` only acts on a title that is still queued. This is its
counterpart for a title whose rip has begun: the MakeMKV command is killed,
the partial file dropped, and the rip moves on. The extractor decides whether
there is anything to stop; when there is not, nothing is changed.
"""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

import app.database as _db
from app.api.websocket import manager as ws_manager
from app.core.extractor import STOP_DEQUEUE, STOP_KILL
from app.database import get_session
from app.main import app
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
from app.services import config_service
from app.services.job_manager import _is_auto_rerippable, _is_rip_failure_review, job_manager
from app.services.matching_coordinator import RIP_FAILURE_ERROR_CODES
from tests.unit.conftest import _unit_session_factory


def async_session():
    # Resolved at call time so the unit conftest's in-memory engine is used.
    return _db.async_session()


@pytest.fixture(autouse=True)
async def _clean_db():
    await _db.init_db()
    async with async_session() as s:
        await s.execute(text("DELETE FROM disc_titles"))
        await s.execute(text("DELETE FROM disc_jobs"))
        await s.commit()


@pytest.fixture
def stop_command(monkeypatch):
    """Stand-in for the extractor's stop, recording what it was asked to stop.

    It answers "this title's command is running" to both the dry run and the
    stop itself; set ``return_value`` or ``side_effect`` for anything else.
    """
    stop = MagicMock(return_value=STOP_KILL)
    monkeypatch.setattr(job_manager._extractor, "stop_title", stop)
    return stop


async def _make_job(
    tmp_path,
    *,
    job_state=JobState.RIPPING,
    title_state=TitleState.RIPPING,
    rerip_attempts=0,
    content_type=ContentType.TV,
    other_title_state=TitleState.PENDING,
):
    async with async_session() as s:
        job = DiscJob(
            drive_id="Z:",
            volume_label="TEST",
            state=job_state,
            content_type=content_type,
            staging_path=str(tmp_path),
        )
        s.add(job)
        await s.commit()
        await s.refresh(job)
        title = DiscTitle(
            job_id=job.id,
            title_index=3,
            duration_seconds=1200,
            state=title_state,
            is_selected=True,
            rerip_attempts=rerip_attempts,
        )
        s.add(title)
        # A second title that is still to rip, so stopping `title` never leaves
        # the job with nothing active (which would complete it inside the stop).
        s.add(
            DiscTitle(
                job_id=job.id,
                title_index=99,
                duration_seconds=1200,
                state=other_title_state,
                is_selected=other_title_state == TitleState.PENDING,
            )
        )
        await s.commit()
        await s.refresh(title)
        return job.id, title.id


async def test_stop_skips_the_title_and_kills_its_command(tmp_path, stop_command):
    (tmp_path / "TEST_t03.mkv").write_bytes(b"x" * 512)
    job_id, title_id = await _make_job(tmp_path)

    assert await job_manager.stop_rip_title(job_id, title_id) == TitleState.SKIPPED

    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.SKIPPED
        assert t.is_selected is False
        assert json.loads(t.match_details) == {
            "reason": "Stopped by user",
            "skipped": True,
            "stopped": True,
        }
    # Asked first, then told. The extractor gets the title, so it can refuse to
    # kill a command that is writing another one, and the file to delete: a
    # title stuck on a read error is not growing, and would otherwise be taken
    # for a finished one.
    assert stop_command.call_args_list == [
        call(job_id, 3, "TEST_t03.mkv", dry_run=True),
        call(job_id, 3, "TEST_t03.mkv"),
    ]


async def test_a_stopped_title_cannot_be_unskipped(tmp_path, stop_command):
    # Its MakeMKV command has come and gone, so nothing would rip it again:
    # back in PENDING it would have no file at the end and fail the job.
    job_id, title_id = await _make_job(tmp_path)
    await job_manager.stop_rip_title(job_id, title_id)

    assert await job_manager.unskip_rip_title(job_id, title_id) is False

    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.SKIPPED
        assert t.is_selected is False


async def test_a_title_skipped_while_queued_can_still_be_unskipped(tmp_path, stop_command):
    job_id, title_id = await _make_job(tmp_path, title_state=TitleState.PENDING)
    await job_manager.skip_rip_title(job_id, title_id)

    assert await job_manager.unskip_rip_title(job_id, title_id) is True


async def test_the_stop_is_broadcast_with_its_reason(tmp_path, stop_command, monkeypatch):
    # The dashboard hides UN-SKIP on a stopped track, which it can only tell
    # from one skipped while queued by the details sent with the state.
    broadcast = AsyncMock()
    monkeypatch.setattr(ws_manager, "broadcast_title_update", broadcast)
    job_id, title_id = await _make_job(tmp_path)

    await job_manager.stop_rip_title(job_id, title_id)

    broadcast.assert_awaited_once()
    assert broadcast.await_args.args == (job_id, title_id, TitleState.SKIPPED.value)
    assert json.loads(broadcast.await_args.kwargs["match_details"])["stopped"] is True


async def test_the_title_is_skipped_before_makemkv_is_killed(tmp_path, monkeypatch):
    # A full-disc pass picks the titles for its per-title fallback from the
    # database the moment it ends, so the stopped title must already be SKIPPED.
    job_id, title_id = await _make_job(tmp_path)
    loop = asyncio.get_running_loop()
    state_at_kill: list[TitleState] = []

    async def _read_state():
        async with async_session() as s:
            return (await s.get(DiscTitle, title_id)).state

    def _stop(jid, index, name, dry_run=False):
        # Runs on a worker thread, as the real one does.
        if not dry_run:
            state_at_kill.append(asyncio.run_coroutine_threadsafe(_read_state(), loop).result(5))
        return STOP_KILL

    monkeypatch.setattr(job_manager._extractor, "stop_title", _stop)

    assert await job_manager.stop_rip_title(job_id, title_id) == TitleState.SKIPPED
    assert state_at_kill == [TitleState.SKIPPED]


async def test_stopping_a_rerip_puts_the_title_back_in_review(tmp_path, stop_command):
    # The title had already failed once and was in REVIEW before the re-rip.
    # Skipping it would take away the chance to try again with a cleaned disc.
    job_id, title_id = await _make_job(tmp_path, rerip_attempts=1)

    assert await job_manager.stop_rip_title(job_id, title_id) == TitleState.REVIEW

    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.REVIEW
        details = json.loads(t.match_details)
        # A rip failure, so the review card offers Re-rip and the matcher leaves
        # the file-less title alone.
        assert details["error"] in RIP_FAILURE_ERROR_CODES
        assert _is_rip_failure_review(t)
        # But never on its own: putting the disc back in must not restart the
        # re-rip the user just stopped, though the attempt cap is not reached.
        assert details["rerip_eligible"] is False
        assert not _is_auto_rerippable(t)
        assert "Automatic re-rip stopped" not in details["message"]
        assert t.is_selected is True
    assert stop_command.call_count == 2


async def test_a_rerip_waiting_for_its_turn_is_dropped_from_the_pass(tmp_path, stop_command):
    # A re-rip of several titles shows them all as ripping. The one that has
    # not begun goes back to review; the extractor drops its command and leaves
    # the running one alone.
    stop_command.return_value = STOP_DEQUEUE
    job_id, title_id = await _make_job(tmp_path, rerip_attempts=1)

    assert await job_manager.stop_rip_title(job_id, title_id) == TitleState.REVIEW

    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.REVIEW
        assert json.loads(t.match_details)["rerip_eligible"] is False


async def test_nothing_is_changed_when_there_is_nothing_to_stop(tmp_path, stop_command):
    # MakeMKV already finished the title, or has moved on to another one. A
    # late click must not throw the finished file away, nor stop the other
    # title: the extractor says there is nothing to stop and the title is left.
    stop_command.return_value = None
    job_id, title_id = await _make_job(tmp_path)

    assert await job_manager.stop_rip_title(job_id, title_id) is None

    async with async_session() as s:
        t = await s.get(DiscTitle, title_id)
        assert t.state == TitleState.RIPPING
        assert t.is_selected is True
        assert t.match_details is None
    # Asked, never told.
    stop_command.assert_called_once_with(job_id, 3, None, dry_run=True)


async def test_a_title_that_finished_while_the_stop_was_checked_is_left_alone(
    tmp_path, monkeypatch
):
    # Its completion lands between the state check and the commit.
    job_id, title_id = await _make_job(tmp_path)

    async def _finish():
        async with async_session() as s:
            t = await s.get(DiscTitle, title_id)
            t.state = TitleState.QUEUED
            s.add(t)
            await s.commit()

    loop = asyncio.get_running_loop()
    calls = []

    def _stop(jid, index, name, dry_run=False):
        calls.append(dry_run)
        asyncio.run_coroutine_threadsafe(_finish(), loop).result(5)
        return STOP_KILL

    monkeypatch.setattr(job_manager._extractor, "stop_title", _stop)

    assert await job_manager.stop_rip_title(job_id, title_id) is None
    assert calls == [True]
    async with async_session() as s:
        assert (await s.get(DiscTitle, title_id)).state == TitleState.QUEUED


async def test_the_title_stays_stopped_when_its_command_ends_just_before_the_kill(
    tmp_path, stop_command
):
    # The dry run found the command running; it exited on its own before the
    # kill. The title was already committed as skipped, which is what the user
    # asked for, and its file is dropped when it lands.
    stop_command.side_effect = [STOP_KILL, None]
    job_id, title_id = await _make_job(tmp_path)

    assert await job_manager.stop_rip_title(job_id, title_id) == TitleState.SKIPPED
    async with async_session() as s:
        assert (await s.get(DiscTitle, title_id)).state == TitleState.SKIPPED


@pytest.mark.parametrize(
    "title_state",
    [TitleState.PENDING, TitleState.QUEUED, TitleState.MATCHED, TitleState.SKIPPED],
)
async def test_only_a_title_being_ripped_can_be_stopped(tmp_path, stop_command, title_state):
    job_id, title_id = await _make_job(tmp_path, title_state=title_state)

    assert await job_manager.stop_rip_title(job_id, title_id) is None

    async with async_session() as s:
        assert (await s.get(DiscTitle, title_id)).state == title_state
    stop_command.assert_not_called()


async def test_stop_is_refused_when_the_job_is_not_ripping(tmp_path, stop_command):
    job_id, title_id = await _make_job(tmp_path, job_state=JobState.MATCHING)
    assert await job_manager.stop_rip_title(job_id, title_id) is None
    stop_command.assert_not_called()


async def test_stop_is_refused_for_another_jobs_title(tmp_path, stop_command):
    job_id, title_id = await _make_job(tmp_path)
    assert await job_manager.stop_rip_title(job_id + 1, title_id) is None
    stop_command.assert_not_called()


async def _job_state(job_id):
    async with async_session() as s:
        return (await s.get(DiscJob, job_id)).state


async def test_stopping_the_last_track_of_a_tv_disc_finishes_the_job(tmp_path, stop_command):
    # Nothing else would: every other track is skipped, so no match will ever
    # come back to run the completion check.
    job_id, title_id = await _make_job(tmp_path, other_title_state=TitleState.SKIPPED)

    await job_manager.stop_rip_title(job_id, title_id)

    assert await _job_state(job_id) == JobState.COMPLETED


async def test_stopping_the_last_track_of_a_movie_leaves_the_end_to_the_rip(tmp_path, stop_command):
    # MakeMKV is still exiting. The rip settles a movie itself once it has
    # (see _run_ripping); finalizing here as well would run the TV path on a
    # movie and race the rip's own ending.
    job_id, title_id = await _make_job(
        tmp_path, content_type=ContentType.MOVIE, other_title_state=TitleState.SKIPPED
    )

    assert await job_manager.stop_rip_title(job_id, title_id) == TitleState.SKIPPED

    assert await _job_state(job_id) == JobState.RIPPING


async def test_a_stopped_title_leaves_the_rip_total(tmp_path, stop_command):
    """The percentage and ETA stop counting a title the user stopped."""
    job_id, title_id = await _make_job(tmp_path)
    planned = {3: 32_000, 99: 30_000}
    assert await job_manager._wanted_rip_bytes(job_id, planned) == 62_000

    await job_manager.stop_rip_title(job_id, title_id)
    assert await job_manager._wanted_rip_bytes(job_id, planned) == 30_000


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
def stop_setting(monkeypatch):
    """The ``stop_track_enabled`` setting, on. Set ``.stop_track_enabled`` to change it."""
    cfg = SimpleNamespace(stop_track_enabled=True)

    async def fake_get_config():
        return cfg

    monkeypatch.setattr(config_service, "get_config", fake_get_config)
    return cfg


async def test_stop_rip_route_stops_the_title(tmp_path, stop_command, stop_setting, client):
    job_id, title_id = await _make_job(tmp_path)

    response = await client.post(f"/api/jobs/{job_id}/titles/{title_id}/stop-rip")

    assert response.status_code == 200
    assert response.json() == {
        "status": "stopped",
        "job_id": job_id,
        "title_id": title_id,
        "title_state": "skipped",
    }
    async with async_session() as s:
        assert (await s.get(DiscTitle, title_id)).state == TitleState.SKIPPED


async def test_stop_rip_route_is_refused_with_the_setting_off(
    tmp_path, stop_command, stop_setting, client
):
    # Off is the default: the endpoint exists but does nothing until it is asked for.
    stop_setting.stop_track_enabled = False
    job_id, title_id = await _make_job(tmp_path)

    response = await client.post(f"/api/jobs/{job_id}/titles/{title_id}/stop-rip")

    assert response.status_code == 409
    assert "Stop control on a ripping track" in response.json()["detail"]
    stop_command.assert_not_called()
    async with async_session() as s:
        assert (await s.get(DiscTitle, title_id)).state == TitleState.RIPPING


async def test_stop_rip_route_reports_a_stopped_rerip_as_back_in_review(
    tmp_path, stop_command, stop_setting, client
):
    job_id, title_id = await _make_job(tmp_path, rerip_attempts=1)

    response = await client.post(f"/api/jobs/{job_id}/titles/{title_id}/stop-rip")

    assert response.status_code == 200
    assert response.json()["title_state"] == "review"


async def test_stop_rip_route_refuses_when_makemkv_is_not_writing_the_title(
    tmp_path, stop_command, stop_setting, client
):
    stop_command.return_value = None
    job_id, title_id = await _make_job(tmp_path)

    response = await client.post(f"/api/jobs/{job_id}/titles/{title_id}/stop-rip")

    assert response.status_code == 400
    assert "not being ripped" in response.json()["detail"]
    async with async_session() as s:
        assert (await s.get(DiscTitle, title_id)).state == TitleState.RIPPING


async def test_stop_rip_route_says_why_it_refused(tmp_path, stop_command, stop_setting, client):
    job_id, title_id = await _make_job(tmp_path, title_state=TitleState.PENDING)

    response = await client.post(f"/api/jobs/{job_id}/titles/{title_id}/stop-rip")

    assert response.status_code == 400
    assert "not being ripped" in response.json()["detail"]


async def test_stop_rip_route_404s_for_an_unknown_job(stop_setting, client):
    response = await client.post("/api/jobs/999/titles/1/stop-rip")
    assert response.status_code == 404
