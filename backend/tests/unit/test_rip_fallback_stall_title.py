"""A stall in the per-title fallback pass must be pinned on the title that stalled.

A full-disc pass that leaves titles missing is followed by a pass that rips
those titles one command each. That pass numbers its commands from 1 again, so
command 1 is the first *missing* title, not the first title of the disc. The
stall callback looked the number up in the full list and sent a title that had
already ripped to review as "stalled".
"""

import asyncio
import json
from pathlib import Path

import pytest
from sqlalchemy import text
from sqlmodel import select

import app.database as _db
from app.core.extractor import RipResult
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
from app.services.job_manager import job_manager


def async_session():
    return _db.async_session()


@pytest.fixture(autouse=True)
async def _clean_db():
    await _db.init_db()
    async with async_session() as s:
        await s.execute(text("DELETE FROM disc_titles"))
        await s.execute(text("DELETE FROM disc_jobs"))
        await s.commit()


class _StallInFallbackExtractor:
    """The full-disc pass rips title 1 only; in the fallback, title 2 stalls."""

    def __init__(self, staging: Path):
        self.staging = staging
        self.fallback_indices: list[int] | None = None

    def skip_title_index(self, job_id, idx):
        pass

    def unskip_title_index(self, job_id, idx):
        pass

    def _write(self, native: int) -> Path:
        p = self.staging / f"TEST_t{native:02d}.mkv"
        p.write_bytes(b"x" * 4096)
        return p

    async def rip_titles(self, drive, output_dir, *, title_indices=None, **kw):
        complete = kw["title_complete_callback"]
        if title_indices is None:
            first = self._write(1)
            complete(1, first)
            # Let the completion land, so title 1 is past ripping by the time
            # the fallback's stall is reported.
            await asyncio.sleep(0.2)
            return RipResult(success=True, output_files=[first])

        self.fallback_indices = list(title_indices)
        # Command 1 of this pass is title 2, and it stalls.
        kw["title_error_callback"](1, "no progress for 120s")
        await asyncio.sleep(0.2)
        third = self._write(3)
        complete(2, third)
        await asyncio.sleep(0.2)
        return RipResult(
            success=True,
            output_files=[third],
            stalled_titles=[1],
            failure_reason="no progress for 120s",
        )


async def _noop_match(job_id, title_id, file_path, *a, **kw):
    """Matching is out of scope: titles stay where the rip left them."""


async def test_a_fallback_stall_is_pinned_on_the_title_that_stalled(tmp_path, monkeypatch):
    staging = tmp_path / "staging"
    staging.mkdir()

    async with async_session() as s:
        job = DiscJob(
            drive_id="Z:",
            volume_label="TEST",
            state=JobState.RIPPING,
            content_type=ContentType.TV,
            staging_path=str(staging),
            total_titles=3,
        )
        s.add(job)
        await s.commit()
        await s.refresh(job)
        for index in (1, 2, 3):
            s.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=index,
                    duration_seconds=1300,
                    file_size_bytes=4096,
                    state=TitleState.PENDING,
                    is_selected=True,
                )
            )
        await s.commit()
        job_id = job.id

    ext = _StallInFallbackExtractor(staging)
    monkeypatch.setattr(job_manager, "_extractor", ext)
    monkeypatch.setattr(job_manager, "_loop", asyncio.get_running_loop())
    monkeypatch.setattr("app.core.sentinel.eject_disc", lambda *_a, **_k: None)
    monkeypatch.setattr(job_manager._matching, "match_single_file", _noop_match)

    await job_manager._run_ripping(job_id)

    assert ext.fallback_indices == [2, 3]
    async with async_session() as s:
        rows = (await s.execute(select(DiscTitle).where(DiscTitle.job_id == job_id))).scalars()
        titles = {t.title_index: t for t in rows}

    # Title 2 stalled: it is the one in review, and re-rippable.
    assert titles[2].state == TitleState.REVIEW
    assert json.loads(titles[2].match_details)["error"] == "rip_stalled"
    # Title 1 ripped in the first pass and must not carry title 2's stall.
    assert titles[1].state != TitleState.REVIEW
    assert "rip_stalled" not in (titles[1].match_details or "")
