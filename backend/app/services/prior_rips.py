"""What became of a disc's tracks the earlier times it was ripped.

A disc that is put back in gets a new job, and the new job's tracks know
nothing of the last one. This finds, for each track, the same track on the
earlier jobs of the same disc, so the dashboard can say which tracks are in
the library already, which did not rip, and which were skipped.

"The same track" is the same volume label, the same source playlist or clip
and the same scanned size. MakeMKV reports a title's size identically every
time it scans a disc, and the size tells apart two discs that share a label
and playlist names (a film's 4K disc and its Blu-ray, or the discs of a TV
set, which all number their playlists from 00800.mpls).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime
from pathlib import PurePath
from typing import Literal

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.core.analyst import _is_generic_disc_name
from app.models.disc_job import DiscJob, DiscTitle, JobState, TitleState
from app.services.matching_coordinator import RIP_FAILURE_ERROR_CODES

Outcome = Literal[
    "filed", "extra", "skipped", "discarded", "did_not_rip", "in_review", "unfinished"
]

# Runtimes are whole seconds and could round differently on a rescan.
DURATION_SLACK_SECONDS = 2

# The server's code for a track the user chose to discard.
_DISCARDED = "skip"

_EPISODE_RE = re.compile(r"^S\d+(?:-?E\d+)+$", re.IGNORECASE)
# Plex/Jellyfin id tags in a filed name, which say nothing to a person.
_ID_TAG_RE = re.compile(r"\s*\{(?:tmdb|imdb|tvdb)-[^}]*\}", re.IGNORECASE)


@dataclass(frozen=True)
class PriorRip:
    """The same track on an earlier job of the disc, and what became of it."""

    job_id: int
    outcome: Outcome
    # What it was filed as: the episode code, or the file's name for a movie
    # or an extra. Only for "filed" and "extra".
    filed_as: str | None
    created_at: datetime | None
    # Where it was added to the library (the earlier title's ``organized_to``).
    # Only for "filed" and "extra".
    library_path: str | None = None


def _is_rip_failure(title: DiscTitle) -> bool:
    if not title.match_details:
        return False
    try:
        details = json.loads(title.match_details)
    except (json.JSONDecodeError, TypeError):
        return False
    return isinstance(details, dict) and details.get("error") in RIP_FAILURE_ERROR_CODES


def _filed_name(title: DiscTitle) -> str | None:
    if title.matched_episode and _EPISODE_RE.match(title.matched_episode):
        return title.matched_episode.upper()
    if title.organized_to:
        return _ID_TAG_RE.sub("", PurePath(title.organized_to).stem).strip() or None
    return None


def prior_outcome(title: DiscTitle, job: DiscJob) -> tuple[Outcome, str | None]:
    """What became of ``title`` on its (earlier) ``job``."""
    if title.state == TitleState.COMPLETED:
        return ("extra" if title.is_extra else "filed"), _filed_name(title)
    if title.state == TitleState.SKIPPED:
        return "skipped", None
    if title.state == TitleState.FAILED:
        return ("discarded" if title.matched_episode == _DISCARDED else "did_not_rip"), None
    if title.state == TitleState.REVIEW and _is_rip_failure(title):
        return "did_not_rip", None
    if job.state == JobState.REVIEW_NEEDED:
        return "in_review", None
    # Ripped, or still waiting to be, when its job was cancelled or failed.
    return "unfinished", None


async def prior_rips(
    session: AsyncSession, job: DiscJob, titles: list[DiscTitle]
) -> dict[int, list[PriorRip]]:
    """Title id → the same track on earlier jobs of this disc, newest first.

    A disc with no label, or a placeholder one (``LOGICAL_VOLUME_ID``), names
    no particular disc, so nothing is matched for it.
    """
    label = (job.volume_label or "").strip()
    if not label or _is_generic_disc_name(label) or job.id is None:
        return {}
    by_track = {
        (title.source_filename, title.file_size_bytes): title
        for title in titles
        if title.source_filename and title.file_size_bytes
    }
    if not by_track:
        return {}

    rows = await session.execute(
        select(DiscTitle, DiscJob)
        .join(DiscJob, DiscTitle.job_id == DiscJob.id)
        .where(
            DiscJob.volume_label == label,
            DiscJob.id < job.id,
            DiscTitle.source_filename.in_({source for source, _ in by_track}),
        )
        .order_by(DiscJob.id.desc(), DiscTitle.title_index)
    )
    found: dict[int, list[PriorRip]] = {}
    for other, other_job in rows.all():
        mine = by_track.get((other.source_filename, other.file_size_bytes))
        if mine is None or mine.id is None:
            continue
        if abs(mine.duration_seconds - other.duration_seconds) > DURATION_SLACK_SECONDS:
            continue
        outcome, filed_as = prior_outcome(other, other_job)
        found.setdefault(mine.id, []).append(
            PriorRip(
                job_id=other_job.id,
                outcome=outcome,
                filed_as=filed_as,
                created_at=other_job.created_at,
                library_path=other.organized_to if outcome in ("filed", "extra") else None,
            )
        )
    return found
