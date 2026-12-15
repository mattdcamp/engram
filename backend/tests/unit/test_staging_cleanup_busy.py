"""Staging cleanup when a file in the folder is still open somewhere.

Over NFS a deleted file that a process still has open is renamed ".nfsXXXX" and
stays until the process lets go, so the folder cannot be removed yet. One failed
attempt used to leave the folder behind for good. Now the delete is retried, and
what a restart interrupted is swept at the next start.
"""

import asyncio
import os
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from app.models import DiscJob, JobState
from app.services import cleanup_service
from app.services.cleanup_service import CleanupService, _holds_only_busy_leftovers, _remove_tree
from tests.unit.conftest import _unit_session_factory


async def _job(staging: Path, *, state=JobState.FAILED, drive_id="/dev/sr0") -> int:
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id=drive_id, volume_label="GOT_S4D2", staging_path=str(staging), state=state
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job.id


async def _set_state(job_id: int, state: JobState) -> None:
    async with _unit_session_factory() as session:
        job = await session.get(DiscJob, job_id)
        job.state = state
        session.add(job)
        await session.commit()


def _staging(tmp_path: Path, name="job_20261214_061421_89") -> Path:
    staging = tmp_path / name
    staging.mkdir()
    (staging / "Show_t01.mkv").write_text("ripped")
    (staging / "Show_t02.mkv").write_text("ripped, and open in FFmpeg")
    return staging


class BusyFile:
    """Makes deletes behave as NFS does while ``name`` is held open.

    The first delete of the folder removes everything else and leaves the open
    file behind under a ".nfs" name; until :meth:`release`, deleting again
    changes nothing.
    """

    def __init__(self, folder: Path, name: str):
        self.folder = folder
        self.name = name
        self.held = True
        self.attempts = 0
        self._real = cleanup_service._remove_tree

    def release(self):
        self.held = False
        for leftover in self.folder.glob(".nfs*"):
            leftover.unlink()

    def remove_tree(self, path: Path) -> list[str]:
        if Path(path) != self.folder or not self.held:
            return self._real(path)
        self.attempts += 1
        for entry in list(self.folder.iterdir()):
            if entry.name == self.name:
                entry.rename(self.folder / ".nfs00000000000000cb00000002")
            elif not entry.name.startswith(".nfs"):
                entry.unlink()
        return sorted(entry.name for entry in self.folder.iterdir())


class Waits(list):
    """The retry waits asked for, in order. ``hold()`` makes them wait for ``go()``."""

    def __init__(self):
        super().__init__()
        self._gate = asyncio.Event()
        self._gate.set()

    def hold(self):
        self._gate.clear()

    def go(self):
        self._gate.set()


@pytest.fixture
def fast_retries(monkeypatch):
    """Retry waits pass at once (or when the test lets them)."""
    waits = Waits()
    real_sleep = asyncio.sleep

    async def sleep(delay, *args, **kwargs):
        if delay:
            waits.append(delay)
            await waits._gate.wait()
        await real_sleep(0)

    monkeypatch.setattr(cleanup_service.asyncio, "sleep", sleep)
    return waits


async def _retry_done(svc: CleanupService, staging: Path) -> None:
    task = svc._retries.get(staging)
    if task is not None:
        await asyncio.wait_for(task, timeout=5)
    await asyncio.sleep(0)


@pytest.mark.unit
class TestRemoveTree:
    def test_a_folder_that_goes_leaves_nothing(self, tmp_path):
        staging = _staging(tmp_path)

        assert _remove_tree(staging) == []
        assert not staging.exists()

    def test_one_stubborn_entry_does_not_keep_the_rest(self, tmp_path):
        staging = _staging(tmp_path)
        real_unlink = os.unlink

        def unlink(path, *args, **kwargs):
            if str(path).endswith("t02.mkv"):
                raise OSError(16, "Device or resource busy")
            return real_unlink(path, *args, **kwargs)

        with patch("os.unlink", side_effect=unlink):
            left = _remove_tree(staging)

        assert left == ["Show_t02.mkv"]
        assert not (staging / "Show_t01.mkv").exists()

    def test_busy_leftovers_are_told_from_real_files(self, tmp_path):
        husk = tmp_path / "job_1"
        (husk / "sub").mkdir(parents=True)
        assert _holds_only_busy_leftovers(husk)

        (husk / ".nfs00000000000000cb00000002").write_text("held")
        assert _holds_only_busy_leftovers(husk)

        (husk / "sub" / "Show_t03.mkv").write_text("a real rip")
        assert not _holds_only_busy_leftovers(husk)


@pytest.mark.unit
class TestRetry:
    async def test_a_folder_in_use_is_deleted_once_it_is_released(
        self, tmp_path, monkeypatch, fast_retries
    ):
        staging = _staging(tmp_path)
        busy = BusyFile(staging, "Show_t02.mkv")
        monkeypatch.setattr(cleanup_service, "_remove_tree", busy.remove_tree)
        job_id = await _job(staging)
        svc = CleanupService()
        fast_retries.hold()

        await svc.delete_staging(job_id)

        # The first attempt removed what it could and left the open file.
        assert [entry.name for entry in staging.iterdir()] == [".nfs00000000000000cb00000002"]
        assert staging in svc._retries

        busy.release()
        fast_retries.go()
        await _retry_done(svc, staging)

        assert not staging.exists()
        assert fast_retries == [cleanup_service.RETRY_DELAYS[0]]
        assert svc._retries == {}

    async def test_it_keeps_trying_then_says_so_and_stops(
        self, tmp_path, monkeypatch, fast_retries, caplog
    ):
        staging = _staging(tmp_path)
        busy = BusyFile(staging, "Show_t02.mkv")
        monkeypatch.setattr(cleanup_service, "_remove_tree", busy.remove_tree)
        job_id = await _job(staging)
        svc = CleanupService()

        with caplog.at_level("WARNING", logger="app.services.cleanup_service"):
            await svc.delete_staging(job_id)
            await _retry_done(svc, staging)

        assert fast_retries == list(cleanup_service.RETRY_DELAYS)
        assert busy.attempts == 1 + len(cleanup_service.RETRY_DELAYS)
        assert staging.exists()
        assert [r.message for r in caplog.records if "Failed to clean staging" in r.message]
        assert svc._retries == {}

    async def test_a_second_delete_does_not_start_a_second_retry(
        self, tmp_path, monkeypatch, fast_retries
    ):
        staging = _staging(tmp_path)
        busy = BusyFile(staging, "Show_t02.mkv")
        monkeypatch.setattr(cleanup_service, "_remove_tree", busy.remove_tree)
        job_id = await _job(staging)
        svc = CleanupService()
        fast_retries.hold()

        await svc.delete_staging(job_id)
        first = svc._retries[staging]
        await svc.delete_staging(job_id)

        assert svc._retries[staging] is first
        busy.release()
        fast_retries.go()
        await _retry_done(svc, staging)
        assert not staging.exists()

    async def test_a_job_retried_from_staging_keeps_its_folder(
        self, tmp_path, monkeypatch, fast_retries
    ):
        """A failed job can be run again from its staging folder; by then the
        folder is in use, and a pending retry must leave it alone."""
        staging = _staging(tmp_path)
        busy = BusyFile(staging, "Show_t02.mkv")
        monkeypatch.setattr(cleanup_service, "_remove_tree", busy.remove_tree)
        job_id = await _job(staging)
        svc = CleanupService()
        fast_retries.hold()

        await svc.delete_staging(job_id)
        await _set_state(job_id, JobState.MATCHING)
        busy.release()
        (staging / "Show_t05.mkv").write_text("ripped again")
        fast_retries.go()
        await _retry_done(svc, staging)

        assert (staging / "Show_t05.mkv").exists()
        assert busy.attempts == 1

    async def test_shutdown_cancels_pending_retries(self, tmp_path, monkeypatch):
        staging = _staging(tmp_path)
        busy = BusyFile(staging, "Show_t02.mkv")
        monkeypatch.setattr(cleanup_service, "_remove_tree", busy.remove_tree)
        job_id = await _job(staging)
        svc = CleanupService()

        await svc.delete_staging(job_id)
        task = svc._retries[staging]
        await svc.cancel_retries()
        await asyncio.sleep(0)

        assert task.cancelled()
        assert svc._retries == {}

    async def test_an_import_source_is_still_never_touched(self, tmp_path, monkeypatch):
        source = _staging(tmp_path, "Seinfeld")
        calls: list = []
        monkeypatch.setattr(cleanup_service, "_remove_tree", lambda path: calls.append(path) or [])
        job_id = await _job(source, state=JobState.COMPLETED, drive_id="import")

        await CleanupService().delete_staging(job_id)

        assert calls == []
        assert (source / "Show_t01.mkv").exists()


def _age(folder: Path, seconds: float) -> None:
    then = time.time() - seconds
    os.utime(folder, (then, then))


@pytest.mark.unit
class TestSweepLeftovers:
    async def test_empty_and_nfs_only_folders_of_finished_jobs_go(self, tmp_path):
        empty = tmp_path / "job_20261214_061421_89"
        empty.mkdir()
        held = tmp_path / "job_20261213_101010_80"
        held.mkdir()
        (held / ".nfs00000000000000cb00000002").write_text("released since")
        for folder in (empty, held):
            _age(folder, 3600)
        await _job(empty)

        removed = await CleanupService().sweep_leftovers(str(tmp_path))

        assert removed == 2
        assert not empty.exists()
        assert not held.exists()

    async def test_a_folder_with_a_real_file_is_kept_whatever_the_policy(self, tmp_path):
        kept = _staging(tmp_path, "job_20261201_090000_70")
        _age(kept, 86400)
        await _job(kept)

        assert await CleanupService().sweep_leftovers(str(tmp_path)) == 0
        assert (kept / "Show_t01.mkv").exists()

    async def test_the_folder_of_a_job_in_progress_is_kept(self, tmp_path):
        ripping = tmp_path / "job_20261214_190451_94"
        ripping.mkdir()
        _age(ripping, 3600)
        await _job(ripping, state=JobState.RIPPING)

        assert await CleanupService().sweep_leftovers(str(tmp_path)) == 0
        assert ripping.exists()

    async def test_a_brand_new_folder_is_kept(self, tmp_path):
        fresh = tmp_path / "job_20261214_200000_95"
        fresh.mkdir()

        assert await CleanupService().sweep_leftovers(str(tmp_path)) == 0
        assert fresh.exists()

    async def test_only_job_folders_directly_under_the_root_are_looked_at(self, tmp_path):
        other = tmp_path / "exports"
        other.mkdir()
        nested = tmp_path / "keep" / "job_1"
        nested.mkdir(parents=True)
        for folder in (other, nested, tmp_path / "keep"):
            _age(folder, 3600)

        assert await CleanupService().sweep_leftovers(str(tmp_path)) == 0
        assert other.exists()
        assert nested.exists()

    async def test_a_missing_staging_root_is_not_an_error(self, tmp_path):
        assert await CleanupService().sweep_leftovers(str(tmp_path / "nowhere")) == 0
