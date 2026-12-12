"""Where a review decision would file each track, before anything moves.

The review page shows the library path beside each choice, so a wrong show
folder, season or name is seen before the disc is filed rather than after.
The paths come from the organizer's own destination functions (the ones
History's edits use), so the preview and the filing cannot disagree on naming.

Pure apart from looking whether a file is already there. An ``{episode_title}``
naming format makes a (cached) roster request, so callers run this off the
event loop.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from app.core.episode_codes import parse_episode_code
from app.core.media_formats import library_suffix
from app.core.organizer import (
    _existing_media,
    movie_destination,
    movie_extras_dir,
    tv_episode_destination,
    tv_extra_destination,
)
from app.services.history_edits import (
    JobInfo,
    Roots,
    TrackInfo,
    _movie_edition,
    _movie_naming,
    _tmdb_str,
)

# What the review sends in place of an episode code.
EXTRA = "extra"
DISCARD = "skip"


@dataclass(frozen=True)
class Decision:
    """One track's choice on the review page."""

    title_id: int
    # TV: an episode code, ``extra`` or ``skip``. Movie: None for the feature,
    # or ``extra`` / ``skip``.
    code: str | None = None
    edition: str | None = None


@dataclass(frozen=True)
class Destination:
    """Where one track would go."""

    title_id: int
    # The full path, and the same path from the library folder down. None when
    # the track is not filed (discarded) or the path cannot be worked out.
    path: str | None = None
    relative_path: str | None = None
    # True when ``path`` is the folder the file goes into (a movie's Extras/),
    # because the file's own name is only picked when it is filed.
    is_folder: bool = False
    # Another file already holds this place in the library.
    exists: bool = False
    problem: str | None = None


def _relative(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.as_posix()


def _one(
    info: JobInfo, track: TrackInfo, source: str | None, decision: Decision, roots: Roots
) -> Destination:
    title_id = track.title_id
    code = (decision.code or "").strip() or None
    if code == DISCARD:
        return Destination(title_id)
    is_tv = info.content_type == "tv"
    root = roots.tv if is_tv else roots.movies
    if root is None:
        kind = "TV" if is_tv else "movie"
        return Destination(title_id, problem=f"The {kind} library folder is not set.")
    suffix = library_suffix(source or "track.mkv")
    is_folder = False
    if is_tv:
        if code == EXTRA:
            season = info.season
            if season is None:
                parsed = parse_episode_code(track.matched_episode or "")
                season = parsed[0] if parsed else 1
            target = tv_extra_destination(
                info.title,
                season,
                suffix,
                root,
                disc_number=info.disc_number,
                title_index=track.title_index,
                year=info.year,
                tmdb_id=_tmdb_str(info.tmdb_id),
                cfg=roots.cfg,
            )
        elif code is None:
            return Destination(title_id, problem="No episode chosen yet.")
        else:
            try:
                target = tv_episode_destination(
                    info.title,
                    code,
                    suffix,
                    root,
                    year=info.year,
                    tmdb_id=_tmdb_str(info.tmdb_id),
                    ordering=track.episode_ordering or "aired",
                    episode_namespace=info.episode_namespace,
                    cfg=roots.cfg,
                )
            except ValueError:
                return Destination(title_id, problem=f"{code} is not an episode code.")
    else:
        name, clean = _movie_naming(info)
        if code == EXTRA:
            target = movie_extras_dir(
                root, name, info.year, tmdb_id=info.tmdb_id, already_clean=clean, cfg=roots.cfg
            )
            is_folder = True
        else:
            target = movie_destination(
                root,
                name,
                info.year,
                suffix,
                tmdb_id=info.tmdb_id,
                edition=_movie_edition(info, decision.edition),
                already_clean=clean,
                cfg=roots.cfg,
            )
    exists = False
    if not is_folder:
        try:
            exists = _existing_media(target) is not None
        except OSError:
            exists = False
    return Destination(
        title_id,
        path=str(target),
        relative_path=_relative(target, root),
        is_folder=is_folder,
        exists=exists,
    )


def preview_destinations(
    info: JobInfo,
    sources: dict[int, str | None],
    decisions: list[Decision],
    roots: Roots,
) -> list[Destination]:
    """Where each decision would file its track. Unknown tracks are left out."""
    tracks = {track.title_id: track for track in info.tracks}
    found = []
    for decision in decisions:
        track = tracks.get(decision.title_id)
        if track is None:
            continue
        found.append(_one(info, track, sources.get(decision.title_id), decision, roots))
    return found
