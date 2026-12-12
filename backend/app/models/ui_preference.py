"""Interface preferences stored on the server, one row per key.

Engram has no login, so "the user" is the install: a preference saved on the
phone shows on the PC. The v2 interface keeps every preference here instead of
in the browser's localStorage.

A key/value table rather than columns on ``AppConfig``: a preference stays out
of ``PUT /api/config``, the settings export and ``database._migrate_app_config``
(which rebuilds the app_config row on schema changes), and two devices writing
different keys never overwrite each other. Defaults live in the frontend: an
absent key means "use the default".
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlmodel import Field, SQLModel


class UiPreference(SQLModel, table=True):
    """One interface preference: a JSON-encoded value under a dotted key."""

    __tablename__ = "ui_preferences"

    # e.g. "settings.last_section"
    key: str = Field(primary_key=True)
    # json.dumps of the value the client sent
    value: str
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
