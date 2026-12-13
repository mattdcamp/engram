"""A box set the user is ripping disc after disc (box-set mode).

One set is active at a time (``finished_at`` is None); finished ones are kept as
history. A TV set is a show (its TMDB id) with an optional season range. A movie
set is a TMDB collection (``tmdb_id`` is the collection's id) or a hand-picked
list of films (``tmdb_id`` None); either way the films are kept in
``movies_json`` as they were when the set was started, in the set's order.

Discs ripped while the set was active point at it through
``DiscJob.box_set_id``. The rules live in ``app.services.box_sets``.
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlmodel import Field, SQLModel


class BoxSet(SQLModel, table=True):
    """A TV show (and season range) or a set of films being ripped as one job of work."""

    __tablename__ = "box_sets"

    id: int | None = Field(default=None, primary_key=True)
    # "tv" | "movie"
    kind: str
    # The show's or the collection's name ("Game of Thrones", "Harry Potter Collection").
    name: str
    # TV: the show's TMDB id. Movies: the collection's TMDB id, None for a hand-picked list.
    tmdb_id: int | None = Field(default=None)
    year: int | None = Field(default=None)
    poster_path: str | None = Field(default=None)
    # TV only: the seasons the set covers, both ends included. None = every season.
    season_first: int | None = Field(default=None)
    season_last: int | None = Field(default=None)
    # Movies only: JSON list of {"tmdb_id", "title", "year", "runtime"} (runtime in
    # minutes or null), in the set's order.
    movies_json: str | None = Field(default=None)
    started_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    # None while the set is active.
    finished_at: datetime | None = Field(default=None, index=True)
