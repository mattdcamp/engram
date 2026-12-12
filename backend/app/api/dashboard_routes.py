"""What the v2 dashboard says about each disc beyond the job row itself.

One request for every disc on the dashboard (the same jobs ``GET /api/jobs``
lists), so the cards need no per-disc fetch for:

- a repeat disc: the disc was ripped before, and what became of it (when, what
  it was filed as, how many of this disc's tracks are in the library already);
- a rip that won't fit: the bytes still to rip (or to file) against the free
  space where they will go.
"""

from __future__ import annotations

import asyncio
from collections import defaultdict
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.api.routes import RECENT_TERMINAL_JOB_LIMIT
from app.api.storage_routes import configured_paths, volume_usage
from app.database import get_session
from app.models.disc_job import (
    TERMINAL_JOB_STATES,
    ContentType,
    DiscJob,
    DiscTitle,
    TitleState,
)
from app.services.prior_rips import PriorRip, prior_rips

router = APIRouter(prefix="/api", tags=["v2"])

# Outcomes that put a file in the library.
_IN_LIBRARY = frozenset({"filed", "extra"})
# Tracks MakeMKV has still to write to staging.
_TO_RIP = frozenset({TitleState.PENDING, TitleState.RIPPING})
# Tracks that will not be filed.
_NOT_FILED = frozenset({TitleState.SKIPPED, TitleState.FAILED, TitleState.COMPLETED})


class RepeatDiscResponse(BaseModel):
    """This disc was ripped before."""

    # The earlier job to point at: the newest that filed something, else the newest.
    earlier_job_id: int
    # When that job finished (or started, if it never finished), ISO 8601.
    earlier_at: str | None
    # What it was filed as: "Blade Runner (1982)", "Firefly · Season 1".
    earlier_name: str
    earlier_state: str
    # This disc's tracks already in the library from an earlier rip.
    tracks_in_library: int
    # This disc's tracks seen on any earlier rip.
    tracks_seen_before: int
    total_tracks: int


class SpaceWarningResponse(BaseModel):
    """The rest of this disc won't fit where it is going."""

    role: str  # staging | movies | tv
    needed_bytes: int
    free_bytes: int


class DiscSummaryResponse(BaseModel):
    job_id: int
    repeat: RepeatDiscResponse | None = None
    # Bytes MakeMKV has still to write (pending and ripping tracks).
    bytes_to_rip: int = 0
    space_warning: SpaceWarningResponse | None = None


def job_display_name(job: DiscJob) -> str:
    """The name a person knows the disc by: TMDB's, else the detected title, else the label."""
    title = job.tmdb_name or job.detected_title or job.volume_label or f"Job {job.id}"
    if job.content_type == ContentType.TV and job.detected_season is not None:
        return f"{title} · Season {job.detected_season}"
    return f"{title} ({job.tmdb_year})" if job.tmdb_year else title


def summarize_repeat(
    titles: list[DiscTitle], earlier: dict[int, list[PriorRip]]
) -> tuple[int, int, int] | None:
    """(earlier job id to show, tracks in library, tracks seen before), or None."""
    seen = [rips for title in titles if (rips := earlier.get(title.id or -1))]
    if not seen:
        return None
    in_library = sum(1 for rips in seen if any(r.outcome in _IN_LIBRARY for r in rips))
    filing_jobs = [r.job_id for rips in seen for r in rips if r.outcome in _IN_LIBRARY]
    any_jobs = [r.job_id for rips in seen for r in rips]
    return max(filing_jobs or any_jobs), in_library, len(seen)


def space_warning(
    needed_bytes: int, usage_free: int | None, role: str
) -> SpaceWarningResponse | None:
    if needed_bytes <= 0 or usage_free is None or needed_bytes <= usage_free:
        return None
    return SpaceWarningResponse(role=role, needed_bytes=needed_bytes, free_bytes=usage_free)


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


async def dashboard_jobs(session: AsyncSession) -> list[DiscJob]:
    """The jobs ``GET /api/jobs`` lists: every unfinished one plus the newest finished."""
    uncleared = DiscJob.cleared_at.is_(None)
    recent_terminal = (
        (
            await session.execute(
                select(DiscJob.id)
                .where(uncleared, DiscJob.state.in_(list(TERMINAL_JOB_STATES)))
                .order_by(DiscJob.created_at.desc())
                .limit(RECENT_TERMINAL_JOB_LIMIT)
            )
        )
        .scalars()
        .all()
    )
    result = await session.execute(
        select(DiscJob)
        .where(
            uncleared,
            or_(
                DiscJob.state.not_in(list(TERMINAL_JOB_STATES)),
                DiscJob.id.in_(recent_terminal),
            ),
        )
        .order_by(DiscJob.created_at.desc())
    )
    return list(result.scalars().all())


@router.get("/dashboard/discs", response_model=list[DiscSummaryResponse])
async def get_disc_summaries(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[DiscSummaryResponse]:
    """Repeat-disc and free-space notes for every disc on the dashboard."""
    jobs = await dashboard_jobs(session)
    if not jobs:
        return []
    rows = await session.execute(
        select(DiscTitle)
        .where(DiscTitle.job_id.in_([job.id for job in jobs]))
        .order_by(DiscTitle.title_index)
    )
    titles_by_job: dict[int, list[DiscTitle]] = defaultdict(list)
    for title in rows.scalars().all():
        titles_by_job[title.job_id].append(title)

    repeats: dict[int, tuple[int, int, int]] = {}
    for job in jobs:
        titles = titles_by_job.get(job.id or -1, [])
        summary = summarize_repeat(titles, await prior_rips(session, job, titles))
        if summary:
            repeats[job.id] = summary
    earlier_ids = {summary[0] for summary in repeats.values()}
    earlier_jobs = {
        job.id: job
        for job in (
            await session.execute(select(DiscJob).where(DiscJob.id.in_(earlier_ids)))
        ).scalars()
    }

    active = [job for job in jobs if job.state not in TERMINAL_JOB_STATES]
    paths = await configured_paths() if active else {}
    usage = {role: await asyncio.to_thread(volume_usage, path) for role, path in paths.items()}

    out: list[DiscSummaryResponse] = []
    for job in jobs:
        titles = titles_by_job.get(job.id or -1, [])
        response = DiscSummaryResponse(job_id=job.id)
        if job.id in repeats and repeats[job.id][0] in earlier_jobs:
            earlier_id, in_library, seen = repeats[job.id]
            earlier = earlier_jobs[earlier_id]
            response.repeat = RepeatDiscResponse(
                earlier_job_id=earlier_id,
                earlier_at=_iso(earlier.completed_at or earlier.created_at),
                earlier_name=job_display_name(earlier),
                earlier_state=str(earlier.state),
                tracks_in_library=in_library,
                tracks_seen_before=seen,
                total_tracks=len(titles),
            )
        if job.state not in TERMINAL_JOB_STATES:
            response.bytes_to_rip = sum(t.file_size_bytes for t in titles if t.state in _TO_RIP)
            response.space_warning = _space_for(job, titles, response.bytes_to_rip, usage)
        out.append(response)
    return out


def _space_for(job, titles, bytes_to_rip, usage) -> SpaceWarningResponse | None:
    staging = usage.get("staging")
    warning = space_warning(bytes_to_rip, staging.free_bytes if staging else None, "staging")
    if warning:
        return warning
    role = {ContentType.MOVIE: "movies", ContentType.TV: "tv"}.get(job.content_type)
    library = usage.get(role) if role else None
    # Filing within one filesystem is a rename and needs no extra space.
    if library is None or (staging is not None and staging.device == library.device):
        return None
    to_file = sum(t.file_size_bytes for t in titles if t.state not in _NOT_FILED)
    return space_warning(to_file, library.free_bytes, role)
