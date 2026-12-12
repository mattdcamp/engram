"""Keep what Engram chose before a person changes it.

A review decision, a reassignment, a re-identify or an edit from History
overwrites the fields Engram filled in itself (``matched_episode``,
``match_confidence``, the disc's title and season). These helpers copy Engram's
values aside the first time that happens, so History can show "Engram chose X,
you chose Y". They only ever write once: a second correction must not replace
Engram's pick with the person's first one.

Records from before this existed have no copy; History says "not recorded".
"""

from __future__ import annotations

import json
from datetime import UTC, datetime

from app.models.disc_job import DiscJob, DiscTitle

# Identity sources that mean a person, not Engram, named the disc.
USER_IDENTITY_SOURCES = frozenset({"manual", "manual_correction", "user"})
# Match sources that mean a person, not Engram, chose the track's assignment.
USER_MATCH_SOURCES = frozenset({"user"})


def _now() -> str:
    return datetime.now(UTC).isoformat()


def auto_choice_of(title: DiscTitle) -> dict:
    """Engram's current assignment of ``title``, as recorded in ``auto_choice_json``."""
    state = title.state.value if hasattr(title.state, "value") else title.state
    return {
        "matched_episode": title.matched_episode,
        "confidence": title.match_confidence,
        "source": title.match_source,
        "is_extra": bool(title.is_extra),
        "edition": title.edition,
        "state": state,
        "recorded_at": _now(),
    }


def record_auto_choice(title: DiscTitle) -> None:
    """Copy Engram's assignment of ``title`` aside before a person decides it.

    No-op when a copy exists already, or when the current assignment is itself
    a person's (then Engram's pick was overwritten before this was recorded).
    """
    if title.auto_choice_json is not None:
        return
    if (title.match_source or "") in USER_MATCH_SOURCES:
        return
    title.auto_choice_json = json.dumps(auto_choice_of(title))


def auto_identity_of(job: DiscJob) -> dict:
    """Engram's current identity of ``job``, as recorded in ``auto_identity_json``."""
    content_type = (
        job.content_type.value if hasattr(job.content_type, "value") else job.content_type
    )
    return {
        "title": job.detected_title,
        "tmdb_id": job.tmdb_id,
        "tmdb_name": job.tmdb_name,
        "year": job.tmdb_year,
        "content_type": content_type,
        "season": job.detected_season,
        "source": job.classification_source,
        "confidence": job.classification_confidence,
        "recorded_at": _now(),
    }


def record_auto_identity(job: DiscJob) -> None:
    """Copy Engram's identity of ``job`` aside before a person corrects it."""
    if job.auto_identity_json is not None:
        return
    if (job.classification_source or "") in USER_IDENTITY_SOURCES:
        return
    job.auto_identity_json = json.dumps(auto_identity_of(job))


def load_json(value: str | None) -> dict | None:
    """A recorded copy, or None when absent or unreadable."""
    if not value:
        return None
    try:
        parsed = json.loads(value)
    except (json.JSONDecodeError, TypeError):
        return None
    return parsed if isinstance(parsed, dict) else None
