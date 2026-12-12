"""How History describes a disc: its outcome, and who chose what.

Pure functions over the records, shared by the History list (``routes.py``)
and the History detail (``history_edit_routes.py``).
"""

from __future__ import annotations

from typing import Literal

from app.models.disc_job import DiscJob, DiscTitle, JobState
from app.services.choice_record import (
    USER_IDENTITY_SOURCES,
    USER_MATCH_SOURCES,
    load_json,
)

# What JobManager.cancel_job writes as the failure reason of a cancelled disc.
CANCELLED_MESSAGE = "Cancelled by user"

Outcome = Literal["filed", "failed", "cancelled", "in_progress"]


def job_outcome(state: JobState | str, error_message: str | None) -> Outcome:
    """Filed, failed or cancelled (a cancel is recorded as a failure with this reason)."""
    value = state.value if hasattr(state, "value") else state
    if value == JobState.COMPLETED.value:
        return "filed"
    if value == JobState.FAILED.value:
        return "cancelled" if (error_message or "").strip() == CANCELLED_MESSAGE else "failed"
    return "in_progress"


def _pick(matched_episode, is_extra, edition, confidence, source) -> dict:
    return {
        "matched_episode": matched_episode,
        "is_extra": bool(is_extra),
        "edition": edition,
        "confidence": confidence,
        "source": source,
    }


def track_choice(title: DiscTitle) -> dict:
    """What Engram chose for a track and what the person chose, where recorded.

    ``engram`` is None when Engram's pick was overwritten before it was kept
    (records from before choices were recorded); ``user`` is None when no
    manual decision is recorded.
    """
    current = _pick(
        title.matched_episode,
        title.is_extra,
        title.edition,
        title.match_confidence,
        title.match_source,
    )
    snapshot = load_json(title.auto_choice_json)
    if snapshot is not None:
        engram = _pick(
            snapshot.get("matched_episode"),
            snapshot.get("is_extra"),
            snapshot.get("edition"),
            snapshot.get("confidence"),
            snapshot.get("source"),
        )
        return {"engram": engram, "user": current, "decided_at": snapshot.get("recorded_at")}
    if (title.match_source or "") in USER_MATCH_SOURCES:
        return {"engram": None, "user": current, "decided_at": None}
    return {"engram": current, "user": None, "decided_at": None}


def _identity(title, tmdb_id, tmdb_name, year, content_type, season, source, confidence) -> dict:
    content_type = content_type.value if hasattr(content_type, "value") else content_type
    return {
        "title": title,
        "tmdb_id": tmdb_id,
        "tmdb_name": tmdb_name,
        "year": year,
        "content_type": content_type,
        "season": season,
        "source": source,
        "confidence": confidence,
    }


def identity_choice(job: DiscJob) -> dict:
    """What Engram identified the disc as and what the person chose, where recorded."""
    current = _identity(
        job.detected_title,
        job.tmdb_id,
        job.tmdb_name,
        job.tmdb_year,
        job.content_type,
        job.detected_season,
        job.classification_source,
        job.classification_confidence,
    )
    snapshot = load_json(job.auto_identity_json)
    if snapshot is not None:
        engram = _identity(
            snapshot.get("title"),
            snapshot.get("tmdb_id"),
            snapshot.get("tmdb_name"),
            snapshot.get("year"),
            snapshot.get("content_type"),
            snapshot.get("season"),
            snapshot.get("source"),
            snapshot.get("confidence"),
        )
        return {"engram": engram, "user": current, "decided_at": snapshot.get("recorded_at")}
    if (job.classification_source or "") in USER_IDENTITY_SOURCES:
        return {"engram": None, "user": current, "decided_at": None}
    return {"engram": current, "user": None, "decided_at": None}
