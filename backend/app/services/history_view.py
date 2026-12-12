"""How History describes a disc: its outcome, and who chose what.

Pure functions over the records, shared by the History list (``routes.py``)
and the History detail (``history_edit_routes.py``).
"""

from __future__ import annotations

import os
from datetime import datetime
from typing import Literal

from app.models.disc_job import DiscJob, DiscTitle, JobState
from app.services.choice_record import (
    USER_IDENTITY_SOURCES,
    USER_MATCH_SOURCES,
    load_json,
)
from app.services.prior_rips import prior_outcome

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


# ---------------------------------------------------------------------------
# CSV export
# ---------------------------------------------------------------------------

CSV_COLUMNS = [
    "Finished",
    "Title",
    "Year",
    "Type",
    "Season",
    "Disc label",
    "Disc outcome",
    "Track",
    "Minutes",
    "Size (GB)",
    "Track outcome",
    "Episode",
    "Edition",
    "Chosen by",
    "Engram's pick",
    "Engram's confidence",
    "File",
]

_TRACK_OUTCOMES = {
    "filed": "In library",
    "extra": "In library as an extra",
    "skipped": "Skipped",
    "discarded": "Discarded",
    "did_not_rip": "Did not rip",
    "in_review": "In review",
    "unfinished": "Unfinished",
}
_DISC_OUTCOMES = {
    "filed": "In library",
    "failed": "Failed",
    "cancelled": "Cancelled",
    "in_progress": "In progress",
}


def csv_cell(value: object) -> str:
    """A cell's text. One that a spreadsheet would run as a formula is quoted off."""
    text = "" if value is None else str(value)
    if text[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text
    return text


def _pick_text(pick: dict | None) -> str:
    if pick is None:
        return ""
    if pick.get("is_extra"):
        return "Extra"
    return pick.get("matched_episode") or pick.get("edition") or ""


def _when(value: datetime | None) -> str:
    return value.strftime("%Y-%m-%d %H:%M") if value else ""


def history_csv_rows(job: DiscJob, titles: list[DiscTitle]) -> list[list[str]]:
    """The export's rows for one disc: one per track, or one for a disc with none."""
    content_type = (
        job.content_type.value if hasattr(job.content_type, "value") else job.content_type
    )
    disc = [
        _when(job.completed_at or job.created_at),
        job.tmdb_name or job.detected_title or "",
        job.tmdb_year or "",
        {"tv": "TV", "movie": "Movie"}.get(content_type or "", content_type or ""),
        job.detected_season if job.detected_season is not None else "",
        job.volume_label or "",
        _DISC_OUTCOMES[job_outcome(job.state, job.error_message)],
    ]
    if not titles:
        return [[csv_cell(v) for v in disc + [""] * (len(CSV_COLUMNS) - len(disc))]]
    rows = []
    for title in sorted(titles, key=lambda t: t.title_index):
        outcome, _ = prior_outcome(title, job)
        choice = track_choice(title)
        engram = choice["engram"]
        confidence = engram.get("confidence") if engram else None
        track = [
            title.title_index + 1,
            round(title.duration_seconds / 60) if title.duration_seconds else "",
            f"{title.file_size_bytes / 1e9:.2f}" if title.file_size_bytes else "",
            _TRACK_OUTCOMES.get(outcome, outcome),
            "" if title.is_extra else (title.matched_episode or ""),
            title.edition or "",
            "You" if choice["user"] is not None else "Engram",
            _pick_text(engram),
            f"{round(confidence * 100)}%" if confidence else "",
            title.organized_to or "",
        ]
        rows.append([csv_cell(v) for v in disc + track])
    return rows


# ---------------------------------------------------------------------------
# Library drift
# ---------------------------------------------------------------------------


def missing_files(paths: list[str]) -> set[str]:
    """The ``paths`` with nothing at them any more.

    A filed file that was renamed, moved or deleted by hand afterwards. Touches
    the disk once per path, so callers run it off the event loop.
    """
    return {path for path in paths if path and not os.path.exists(path)}
