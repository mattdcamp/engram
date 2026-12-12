"""A change made to a disc's record after it was filed, from History.

One row per applied edit: a new identity for the disc, or a new assignment for
one of its tracks. It keeps what changed (before and after), which files moved
where, and when, so the History detail can show the disc's story. Nothing here
is ever replayed; it is a log.
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlmodel import Field, SQLModel


class HistoryEdit(SQLModel, table=True):
    """An applied after-the-fact edit of a filed disc."""

    __tablename__ = "history_edits"

    id: int | None = Field(default=None, primary_key=True)
    job_id: int = Field(foreign_key="disc_jobs.id", index=True)
    # The track edited; None for a change of the disc's identity.
    title_id: int | None = Field(default=None)
    # "identity" or "track".
    kind: str
    # One line in words: "Firefly S1 -> Firefly S2", "Track 3: S01E03 -> Extra".
    summary: str
    # JSON objects describing the record before and after the edit.
    before_json: str
    after_json: str
    # JSON list of {"from", "to"} file moves that were done (empty for a
    # record-only edit).
    moves_json: str = "[]"
    # True when the user chose to update the record without moving files
    # (the library file was missing or had been renamed by hand).
    record_only: bool = False
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
