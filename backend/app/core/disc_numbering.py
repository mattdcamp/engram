"""The episode numbers printed on a show's discs, beside the aired numbers.

A box set can count a season differently from the aired order the library
uses. The West Wing season 3 opens with a special, so every episode on its
discs is numbered one higher than its aired number; season 4 counts its
two-part opener as one episode, so the rest are one lower. TMDB records such a
release as a DVD-type episode group. This module reads that group through
``app.core.episode_ordering`` (the projection the DVD file-name ordering uses)
and keeps only the episodes whose disc number differs.

Presentation only: nothing here changes a match, a file name or the library.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from loguru import logger

from app.core import episode_ordering
from app.matcher import tmdb_client


@dataclass(frozen=True)
class DiscNumbering:
    """A show's disc order, where it differs from the aired order."""

    # TMDB's name for the release order, e.g. "Blu-Ray Order".
    label: str
    # Aired code -> disc code ("S03E17" -> "S03E18"), only episodes that differ.
    codes: dict[str, str] = field(default_factory=dict)

    def disc_code(self, season: int, episode: int) -> str | None:
        """The disc's code for an aired episode, or None when it is the same."""
        return self.codes.get(_code(season, episode))


def _code(season: int, episode: int) -> str:
    return f"S{season:02d}E{episode:02d}"


def disc_numbering(tmdb_id: int | str | None, api_key: str) -> DiscNumbering | None:
    """The disc numbering of a show, or None when there is nothing to show.

    None covers every quiet case: no TMDB key, no disc order on TMDB, a failed
    fetch, or a disc order that numbers every episode as the aired order does.
    Blocking (TMDB, cached after the first read): call it off the event loop.
    Never raises.
    """
    if tmdb_id is None or not api_key:
        return None
    try:
        group_id = episode_ordering.resolve_episode_group_id(
            str(tmdb_id), episode_ordering.ORDERING_DVD, api_key
        )
        if not group_id:
            return None
        detail = tmdb_client.fetch_episode_group(group_id, api_key)
        if not detail:
            return None
        projection = episode_ordering.build_projection(detail)
    except Exception as e:  # noqa: BLE001 - a label must never break the page it decorates
        logger.warning(f"Disc numbering lookup failed for show {tmdb_id}: {type(e).__name__}")
        return None
    codes = {
        _code(*aired): _code(*disc) for aired, disc in sorted(projection.items()) if aired != disc
    }
    if not codes:
        return None
    label = str(detail.get("name") or "").strip() or "Disc order"
    return DiscNumbering(label=label, codes=codes)
