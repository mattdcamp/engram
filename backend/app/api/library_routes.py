"""The library gaps view: per TV show, what is missing and which disc holds it.

``GET /api/library/gaps`` walks the TV library (off the event loop: it is often
a network share), compares each show folder that carries a ``{tmdb-N}`` id with
the show's season rosters, and names the discs Engram has seen holding each
missing episode. The rules live in ``app.services.library_gaps``.

The result is kept for ``CACHE_SECONDS``; ``?refresh=true`` walks again.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import asdict
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.database import get_session
from app.models.disc_job import ContentType, DiscJob, DiscTitle
from app.services import library_gaps
from app.services.library_gaps import ShowScan

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["v2"])

CACHE_SECONDS = 300
ROSTER_CACHE_SECONDS = 12 * 3600


class DiscHintResponse(BaseModel):
    """A disc that holds the episode, from Engram's rip history."""

    job_id: int
    volume_label: str
    disc_number: int | None
    source: Literal["history"] = Field(
        description="history: a past rip of this disc matched a track to the episode."
    )


class MissingEpisodeResponse(BaseModel):
    episode_number: int
    name: str = Field(description="The episode's title; empty when the roster wasn't read.")
    discs: list[DiscHintResponse]
    disc_code: str | None = Field(
        default=None,
        description=(
            "The episode's code on the show's discs (e.g. S03E07 for the library's "
            "S03E06), when the discs number it differently; else null."
        ),
    )


class SeasonGapsResponse(BaseModel):
    """One season: ``complete``, ``gaps``, ``not_started`` (nothing of it in the
    library yet) or ``unchecked`` (no roster to compare with; see ``reason``)."""

    season_number: int
    status: library_gaps.SeasonStatus
    present: list[int]
    missing: list[MissingEpisodeResponse]
    episode_count: int | None = Field(description="Episodes aired so far; null when unchecked.")
    not_in_roster: list[int] = Field(
        description="Episodes in the library that the roster doesn't list."
    )
    reason: str | None


class ShowGapsResponse(BaseModel):
    """One show folder. ``checked``: compared with TMDB. ``not_checked``: the
    folder has no ``{tmdb-N}`` id. ``unavailable``: TMDB couldn't be read; the
    seasons list only what is present."""

    folder: str = Field(description="The show's folder name in the TV library.")
    name: str
    year: int | None
    tmdb_id: int | None
    status: library_gaps.ShowStatus
    reason: str | None
    present_count: int
    episode_count: int | None
    missing_count: int
    seasons: list[SeasonGapsResponse]
    numbering: str = Field(
        description=(
            "The show's episode order: aired and tvdb are compared in that numbering; "
            "any other order is compared with the aired order."
        )
    )
    disc_order: str | None = Field(
        default=None,
        description=(
            "TMDB's name for the show's disc order (e.g. Blu-Ray Order), when a "
            "missing episode has a disc_code; else null."
        ),
    )


class LibraryGapsResponse(BaseModel):
    configured: bool = Field(description="A TV library folder is set.")
    reason: str | None = Field(description="Why no shows could be listed, in words.")
    scanned_at: datetime | None = Field(description="When the library was last walked.")
    shows: list[ShowGapsResponse]


# --- TMDB through Engram's own clients -------------------------------------------

_roster_cache: dict[tuple[str, int, int], tuple[float, list[dict]]] = {}


class TmdbRosterSource:
    """Rosters from Engram's existing TMDB/TheTVDB clients.

    Show details come from ``fetch_show_details`` (cached by the TMDB client).
    A season comes from ``season_episodes``, the roster the review page uses,
    in the show's numbering; it has no cache of its own, so successful answers
    are kept here for ``ROSTER_CACHE_SECONDS``.
    """

    def __init__(self, api_key: str, namespaces: dict[int, str]) -> None:
        self._api_key = api_key
        self._namespaces = namespaces

    def show(self, tmdb_id: int) -> dict | None:
        from app.matcher.tmdb_client import fetch_show_details

        return fetch_show_details(tmdb_id)

    def season(self, tmdb_id: int, season: int) -> list[dict]:
        from app.core.episode_namespace import namespace_context, season_episodes

        namespace = self._namespaces.get(tmdb_id, "tmdb")
        key = (namespace, tmdb_id, season)
        hit = _roster_cache.get(key)
        if hit and time.monotonic() - hit[0] < ROSTER_CACHE_SECONDS:
            return hit[1]
        with namespace_context(namespace):
            roster = season_episodes(str(tmdb_id), season, self._api_key)
        if roster:
            _roster_cache[key] = (time.monotonic(), roster)
        return roster or []


# --- The route --------------------------------------------------------------------

_cache: tuple[float, str, LibraryGapsResponse] | None = None
_lock = asyncio.Lock()


def clear_cache() -> None:
    global _cache
    _cache = None
    _roster_cache.clear()


async def _show_numbering(session: AsyncSession, tmdb_ids: set[int], default: str) -> dict:
    from app.models.show_ordering import ShowOrderingPreference

    numbering = dict.fromkeys(tmdb_ids, default or "aired")
    if not tmdb_ids:
        return numbering
    prefs = await session.execute(
        select(ShowOrderingPreference).where(ShowOrderingPreference.tmdb_id.in_(tmdb_ids))
    )
    for pref in prefs.scalars().all():
        if pref.ordering:
            numbering[pref.tmdb_id] = pref.ordering
    return numbering


async def _history_rows(session: AsyncSession, tmdb_ids: set[int]) -> list[tuple]:
    """Every matched track of every TV job of these shows, newest job first.

    Jobs in any state count, cancelled and failed ones included: the disc was
    still seen to hold the episode.
    """
    if not tmdb_ids:
        return []
    result = await session.execute(
        select(
            DiscJob.tmdb_id,
            DiscJob.id,
            DiscJob.volume_label,
            DiscJob.disc_number,
            DiscTitle.matched_episode,
            DiscJob.episode_namespace,
        )
        .join(DiscJob, DiscTitle.job_id == DiscJob.id)
        .where(
            DiscJob.tmdb_id.in_(tmdb_ids),
            DiscJob.content_type == ContentType.TV,
            DiscTitle.matched_episode.is_not(None),
        )
        .order_by(DiscJob.id.desc(), DiscTitle.title_index)
    )
    return [tuple(row) for row in result.all()]


def _add_disc_numbers(report: list[library_gaps.ShowGaps], api_key: str) -> None:
    """Say what the discs call each missing episode, for shows kept in aired order.

    Only shows with something missing are looked up: one TMDB read each, kept
    by the TMDB client afterwards.
    """
    from app.core.disc_numbering import disc_numbering

    for show in report:
        if show.status != "checked" or show.numbering != "aired" or not show.missing_count:
            continue
        found = disc_numbering(show.tmdb_id, api_key)
        if found:
            library_gaps.add_disc_numbers(show, found.label, found.codes)


@router.get("/library/gaps", response_model=LibraryGapsResponse)
async def get_library_gaps(
    session: Annotated[AsyncSession, Depends(get_session)],
    refresh: Annotated[
        bool, Query(description="Walk the library again instead of using the kept result.")
    ] = False,
) -> LibraryGapsResponse:
    """Per TV show in the library: the episodes present, the ones missing, and
    the discs that hold them.

    Shows are compared with TMDB's season rosters (aired episodes only;
    specials only when the library has some). A missing episode names the
    discs whose past rips (any outcome) matched a track to it; nothing is
    guessed when no rip did. The walk is kept for five minutes.
    """
    global _cache
    from app.services.config_service import get_config

    config = await get_config()
    root = (config.library_tv_path or "").strip().strip('"')
    if not root:
        return LibraryGapsResponse(
            configured=False, reason="No TV library folder is set", scanned_at=None, shows=[]
        )

    async with _lock:
        if (
            not refresh
            and _cache is not None
            and _cache[1] == root
            and time.monotonic() - _cache[0] < CACHE_SECONDS
        ):
            return _cache[2]

        try:
            scans: list[ShowScan] = await asyncio.to_thread(
                library_gaps.scan_tv_library, Path(root).expanduser()
            )
        except OSError as e:
            logger.warning("Library gaps: couldn't read the TV library: %s", type(e).__name__)
            return LibraryGapsResponse(
                configured=True,
                reason="Couldn't read the TV library folder",
                scanned_at=None,
                shows=[],
            )

        tmdb_ids = {s.tmdb_id for s in scans if s.tmdb_id is not None}
        numbering = await _show_numbering(
            session, tmdb_ids, getattr(config, "episode_ordering_preference", "aired")
        )
        namespaces = {i: ("tvdb" if n == "tvdb" else "tmdb") for i, n in numbering.items()}
        hints = library_gaps.disc_hints_from_titles(
            await _history_rows(session, tmdb_ids),
            lambda tmdb_id: namespaces.get(tmdb_id, "tmdb"),
        )

        api_key = config.tmdb_api_key or ""
        source = TmdbRosterSource(api_key, namespaces) if api_key else None
        report = await asyncio.to_thread(
            library_gaps.build_report,
            scans,
            source,
            hints,
            date.today(),
            unavailable_reason=None if api_key else "No TMDB API key is set",
            tvdb_shows=frozenset(i for i, n in namespaces.items() if n == "tvdb"),
        )
        for show in report:
            if show.tmdb_id is not None:
                show.numbering = numbering.get(show.tmdb_id, "aired")
        if api_key:
            await asyncio.to_thread(_add_disc_numbers, report, api_key)

        response = LibraryGapsResponse(
            configured=True,
            reason=None,
            scanned_at=datetime.now(UTC),
            shows=[ShowGapsResponse.model_validate(asdict(show)) for show in report],
        )
        _cache = (time.monotonic(), root, response)
        return response
