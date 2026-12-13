"""Which of a disc's tracks are already in the library, known before the rip.

The ``rip_only_missing`` setting skips those tracks so a re-inserted disc rips
only what is missing. Each 4K episode is half an hour of ripping, so this saves
real time; but a wrong skip costs the user a disc re-insert, so the rule only
skips on evidence, never on a guess:

a. **Same disc, ripped before.** :func:`app.services.prior_rips.prior_rips`
   finds this exact track (volume label, playlist or clip, scanned size,
   runtime) on an earlier job, that job added it to the library
   (outcome ``filed``) and the file it was added as is still on disk.
b. **TheDiscDB names the episode** (TV only), the episode's place in the
   library under the job's identity and numbering already holds a file, and
   that file came from an Engram rip whose resolution is at least this
   track's. A library copy of unknown or lower resolution is never grounds
   to skip: the user may be upgrading DVD to Blu-ray to 4K.

Nothing else. No runtime or track-order guessing; a disc with neither kind of
evidence rips everything, as before. A movie is never skipped because some
other disc of it is in the library (an upgrade, or another cut), and a movie
disc is skipped all or nothing: skipping its feature but ripping its extras
would leave an extra to be picked as the feature.

The rule (:func:`decide_track`, :func:`decide_disc`) is pure; the evidence is
gathered by :func:`find_already_in_library`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.models.disc_job import ContentType, DiscJob, DiscTitle, TitleState

logger = logging.getLogger(__name__)

# The match_details key a track skipped by this rule carries, holding the
# evidence (see :class:`InLibrary`). The reason text sits beside it, as with
# every pre-rip skip.
IN_LIBRARY_KEY = "already_in_library"

# Shown on a finished disc whose every track was already in the library, so
# nothing was ripped. Mirrored in frontend/src/v2/dashboard/discPhase.ts.
NOTHING_MISSING_MESSAGE = "Nothing to rip: everything on this disc is already in the library."

# MakeMKV's resolution classes (extractor._parse_resolution), low to high.
# "Unknown" and anything not listed have no rank: never compared.
_RESOLUTION_RANK = {
    "480p": 1,
    "576p": 1,
    "720p": 2,
    "1080p": 3,
    "4K": 4,
    "2160p": 4,
}

# Library roots left at their placeholder (history_edit_routes._UNSET_PATHS).
_UNSET_PATHS = {"", ".", "./library/tv", "./library/movies"}


def resolution_rank(resolution: str | None) -> int | None:
    """1 (DVD) to 4 (4K), or None when the class is unknown."""
    if not resolution:
        return None
    return _RESOLUTION_RANK.get(resolution.strip())


@dataclass(frozen=True)
class SameDiscRip:
    """This track on an earlier job of the same disc, and what became of it."""

    job_id: int
    outcome: str
    # The episode code, or the file's name for a movie.
    filed_as: str | None
    library_path: str | None
    # Whether ``library_path`` is on disk now.
    exists: bool


@dataclass(frozen=True)
class DiscDbHit:
    """TheDiscDB's episode for this track, and what the library holds for it."""

    episode: str
    # The file already in the episode's place, or None when the place is free.
    library_path: str | None
    # The resolution Engram recorded for the rip that put that file there, and
    # that rip's job. None when the file was not put there by Engram.
    library_resolution: str | None = None
    library_job_id: int | None = None


@dataclass(frozen=True)
class InLibrary:
    """Why a track is already in the library."""

    reason: str
    # "same_disc" or "discdb".
    evidence: str
    episode: str | None
    library_path: str
    job_id: int | None

    def details(self) -> dict[str, Any]:
        """The evidence as stored on the title's ``match_details``."""
        return {
            IN_LIBRARY_KEY: {
                "evidence": self.evidence,
                "episode": self.episode,
                "library_path": self.library_path,
                "job_id": self.job_id,
            }
        }


@dataclass
class TrackEvidence:
    """Everything known about one track that could say it is in the library."""

    title_index: int
    video_resolution: str | None = None
    same_disc: list[SameDiscRip] = field(default_factory=list)
    discdb: DiscDbHit | None = None


def decide_track(track: TrackEvidence) -> InLibrary | None:
    """Whether ``track`` is already in the library, strongest evidence first."""
    for rip in track.same_disc:
        if rip.outcome == "filed" and rip.library_path and rip.exists:
            what = rip.filed_as or Path(rip.library_path).stem
            return InLibrary(
                reason=f"Already in the library: {what} (from job {rip.job_id})",
                evidence="same_disc",
                episode=rip.filed_as,
                library_path=rip.library_path,
                job_id=rip.job_id,
            )
    hit = track.discdb
    if hit is not None and hit.library_path:
        mine = resolution_rank(track.video_resolution)
        theirs = resolution_rank(hit.library_resolution)
        if mine is not None and theirs is not None and theirs >= mine:
            return InLibrary(
                reason=f"Already in the library: {hit.episode}",
                evidence="discdb",
                episode=hit.episode,
                library_path=hit.library_path,
                job_id=hit.library_job_id,
            )
    return None


def decide_disc(tracks: list[TrackEvidence], *, is_movie: bool) -> dict[int, InLibrary]:
    """Title index → why it is in the library, for the tracks to skip.

    ``tracks`` are the disc's still-to-rip tracks. A movie disc is skipped all
    or nothing.
    """
    found = {t.title_index: hit for t in tracks if (hit := decide_track(t)) is not None}
    if is_movie and len(found) != len(tracks):
        return {}
    return found


def is_in_library_skip(title: Any) -> bool:
    """A title this rule skipped (and that is still skipped)."""
    if getattr(title, "state", None) != TitleState.SKIPPED or not title.match_details:
        return False
    try:
        details = json.loads(title.match_details)
    except (TypeError, ValueError):
        return False
    return isinstance(details, dict) and isinstance(details.get(IN_LIBRARY_KEY), dict)


def nothing_left_to_rip(titles: list[Any]) -> bool:
    """Nothing is ripped or selected, and this rule skipped at least one track.

    The rip takes "nothing selected" to mean "rip everything", so a disc this
    rule emptied must not be handed to it. A disc with anything selected (a
    re-rip of one title selects just that one) or already ripped is not this
    case.
    """
    if not any(is_in_library_skip(t) for t in titles):
        return False
    if any(getattr(t, "output_filename", None) for t in titles):
        return False
    return not any(t.is_selected for t in titles)


def _same_path(a: str, b: str) -> bool:
    return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))


def _library_root(value: str | None) -> Path | None:
    if not value or str(value).strip() in _UNSET_PATHS:
        return None
    return Path(value).expanduser()


async def _aired_numbering(session: AsyncSession, job: DiscJob, cfg) -> bool:
    """The job's episodes are filed under TMDB aired numbers.

    TheDiscDB publishes TMDB aired numbers, so its episode names a library
    place only when the files are named that way. A show on DVD order or
    TheTVDB numbering (per show or by default) is left to the rip: its S01E02
    may be a different episode.
    """
    from app.models.show_ordering import ShowOrderingPreference

    if (job.episode_namespace or "tmdb") != "tmdb":
        return False
    pref = await session.get(ShowOrderingPreference, job.tmdb_id)
    ordering = (pref.ordering if pref and pref.ordering else None) or getattr(
        cfg, "episode_ordering_preference", "aired"
    )
    return (ordering or "aired") == "aired"


def _discdb_episodes(mappings, indices: set[int]) -> dict[int, str]:
    """Title index → TheDiscDB's episode code, for typed episode titles only."""
    from app.core.episode_codes import format_episode_code

    found: dict[int, str] = {}
    for m in mappings or []:
        if m.index not in indices or m.title_type != "Episode":
            continue
        if not m.season or not m.episode:
            continue
        episodes = list(getattr(m, "episodes", None) or [m.episode])
        found[m.index] = format_episode_code(m.season, episodes)
    return found


def _existing_destinations(
    job: DiscJob, codes: dict[int, str], root: Path, cfg
) -> dict[int, str | None]:
    """Title index → the file already at its episode's library place. Blocking."""
    from app.core.organizer import _existing_media, tv_episode_destination

    found: dict[int, str | None] = {}
    for index, code in codes.items():
        try:
            target = tv_episode_destination(
                job.detected_title or job.volume_label,
                code,
                ".mkv",
                root,
                year=job.tmdb_year,
                tmdb_id=str(job.tmdb_id) if job.tmdb_id else None,
                ordering="aired",
                episode_namespace=job.episode_namespace,
                cfg=cfg,
            )
            existing = _existing_media(target)
        except (ValueError, OSError):
            logger.debug("No library place for %s", code, exc_info=True)
            existing = None
        found[index] = str(existing) if existing is not None else None
    return found


async def _rip_behind(session: AsyncSession, path: str) -> DiscTitle | None:
    """The Engram title whose rip is the library file at ``path``, newest first."""
    name = Path(path).name
    rows = await session.execute(
        select(DiscTitle)
        .where(
            DiscTitle.state == TitleState.COMPLETED,
            DiscTitle.organized_to.is_not(None),
            DiscTitle.organized_to.endswith(name),
        )
        .order_by(DiscTitle.job_id.desc())
    )
    for title in rows.scalars().all():
        if title.organized_to and _same_path(title.organized_to, path):
            return title
    return None


async def find_already_in_library(
    session: AsyncSession,
    job: DiscJob,
    titles: list[DiscTitle],
    *,
    mappings=None,
    cfg=None,
    use_discdb: bool = True,
) -> dict[int, InLibrary]:
    """Title index → why it is already in the library, for the tracks to skip.

    Only still-to-rip tracks (PENDING and selected) are considered.
    ``use_discdb`` is False when the job's identity is not trusted, so a
    DiscDB episode could name a place in the wrong show's folder.
    """
    from app.services.prior_rips import prior_rips

    candidates = [t for t in titles if t.state == TitleState.PENDING and t.is_selected]
    if not candidates:
        return {}
    evidence = {
        t.title_index: TrackEvidence(t.title_index, video_resolution=t.video_resolution)
        for t in candidates
    }

    # a. The same track, added to the library by an earlier job of this disc.
    earlier = await prior_rips(session, job, candidates)
    paths = {
        rip.library_path
        for rips in earlier.values()
        for rip in rips
        if rip.outcome == "filed" and rip.library_path
    }
    on_disk = await asyncio.to_thread(lambda: {p: Path(p).is_file() for p in paths})
    for title in candidates:
        evidence[title.title_index].same_disc = [
            SameDiscRip(
                job_id=rip.job_id,
                outcome=rip.outcome,
                filed_as=rip.filed_as,
                library_path=rip.library_path,
                exists=bool(rip.library_path and on_disk.get(rip.library_path)),
            )
            for rip in earlier.get(title.id or -1, [])
        ]

    # b. TheDiscDB's episode, already in the library at this quality or better.
    root = _library_root(getattr(cfg, "library_tv_path", None)) if cfg is not None else None
    if (
        use_discdb
        and root is not None
        and job.content_type == ContentType.TV
        and job.tmdb_id
        and job.detected_title
        and await _aired_numbering(session, job, cfg)
    ):
        codes = _discdb_episodes(mappings, set(evidence))
        if codes:
            existing = await asyncio.to_thread(_existing_destinations, job, codes, root, cfg)
            for index, code in codes.items():
                path = existing.get(index)
                behind = await _rip_behind(session, path) if path else None
                evidence[index].discdb = DiscDbHit(
                    episode=code,
                    library_path=path,
                    library_resolution=behind.video_resolution if behind else None,
                    library_job_id=behind.job_id if behind else None,
                )

    return decide_disc(
        [evidence[t.title_index] for t in candidates],
        is_movie=job.content_type == ContentType.MOVIE,
    )
