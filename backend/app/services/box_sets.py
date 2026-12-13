"""Box-set mode: rip a show's seasons or a set of films disc after disc.

The user starts a set (one active at a time). While it is active, each new
disc is checked against it as soon as it has been identified
(``identity_for_disc``, called from ``IdentificationCoordinator.identify_disc``):

TV sets
    The show (name, TMDB id, TV) comes from the set, so identification does not
    have to guess or ask. The season is pre-filled, in order, from: the disc
    label or MakeMKV's disc name when it names a season; TheDiscDB when it knows
    the disc as this show; otherwise the set's next season not yet complete
    (library plus discs already ripped under the set), continuing the season of
    the last disc ripped under the set while that season is still incomplete.
    The identity is handed back as a ``ManualIdentity`` with source ``box_set``,
    so it takes exactly the path an armed "this is show X season N" answer takes
    and is recorded as such (``classification_source == "box_set"``).

    The set does NOT take the disc when it clearly is something else
    (``not_part_reason``): TheDiscDB (>= 90%) names another title or a film;
    the disc network names another title; or a strong TMDB identification of
    the label (signal >= 85%, overall >= 85%, not same-name-ambiguous, no
    review, corroborated by the label) names another show or a film. Heuristics
    alone never count: a bonus disc looks like a film to them. Such a disc keeps
    its own identification and carries a "Not part of <set>?" note
    (``box_set_json`` outcome ``not_part``) that the user can override in one tap.

    When the disc's own identification already names the set's show and a
    season, confidently, and the label numbers the disc, the set only links the
    disc (outcome ``linked``) and leaves its identification and provenance alone.

Movie sets
    A disc identified as one of the set's films is linked. A confidently
    identified film outside the set is never renamed. When identification is
    unsure (no TMDB id, unconfirmed, same-name twins, a review), a candidate in
    the set is preferred, one not yet in the library first; with no candidate in
    the set, the one missing film whose TMDB runtime fits the disc's longest
    title is taken, but only when exactly one fits.

Progress (``tv_progress`` / ``movie_progress``) reads the library the same way
the library gaps view does (``library_gaps``) and the discs ripped under the set.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any, Literal

from sqlmodel import select

from app.core.analyst import (
    MOVIE_EXTENDED_ALLOWANCE_MIN,
    MOVIE_RUNTIME_TOLERANCE_MIN,
    DiscAnalyst,
)
from app.core.episode_codes import parse_episode_code
from app.core.media_formats import is_importable_video
from app.models.box_set import BoxSet
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState
from app.services import library_gaps
from app.services.library_gaps import HintMap, MissingEpisode, RosterSource, ShowScan
from app.services.manual_identity import ManualIdentity

logger = logging.getLogger(__name__)

# classification_source of an identity the active set supplied.
SOURCE = "box_set"
# A TMDB identification at least this sure (signal and overall) counts as strong.
STRONG_CONFIDENCE = 0.85
# TheDiscDB at least this sure is trusted to say what the disc is (the same bar
# identification itself uses to let TheDiscDB override everything else).
DISCDB_STRONG = 0.90

SeasonSource = Literal["label", "discdb", "next"]
Outcome = Literal["added", "failed", "review", "working"]


# --- names -----------------------------------------------------------------------


def normalize_name(name: str | None) -> str:
    """Lower case, "&" as "and", punctuation dropped, a leading "the" dropped."""
    text = (name or "").lower().replace("&", " and ")
    text = re.sub(r"[^a-z0-9]+", " ", text).strip()
    return re.sub(r"^the\s+", "", text)


def same_name(a: str | None, b: str | None) -> bool:
    na, nb = normalize_name(a), normalize_name(b)
    return bool(na) and na == nb


# --- the set's films ---------------------------------------------------------------


def set_movies(box_set: BoxSet) -> list[dict]:
    """The set's films, ``[{"tmdb_id", "title", "year", "runtime"}]``, in order."""
    try:
        raw = json.loads(box_set.movies_json or "[]")
    except ValueError:
        return []
    return [m for m in raw if isinstance(m, dict) and isinstance(m.get("tmdb_id"), int)]


def seasons_in_range(box_set: BoxSet, known: Iterable[int]) -> list[int]:
    """The seasons a TV set covers: its range, else every known season but specials."""
    if box_set.season_first is not None or box_set.season_last is not None:
        first = box_set.season_first if box_set.season_first is not None else 1
        last = box_set.season_last if box_set.season_last is not None else first
        return list(range(first, last + 1))
    return sorted({s for s in known if s > 0})


# --- discs ripped under a set --------------------------------------------------------


@dataclass
class SetDisc:
    """A disc ripped while the set was active and taken as part of it."""

    job_id: int
    label: str
    season: int | None
    disc_number: int | None
    tmdb_id: int | None
    outcome: Outcome
    # season -> episode numbers its tracks were matched to
    episodes: dict[int, set[int]] = field(default_factory=dict)


def outcome_of(state: JobState | str | None) -> Outcome:
    value = state.value if isinstance(state, JobState) else str(state or "")
    if value == JobState.COMPLETED.value:
        return "added"
    if value == JobState.FAILED.value:
        return "failed"
    if value == JobState.REVIEW_NEEDED.value:
        return "review"
    return "working"


def disc_from_job(job: DiscJob, matched_codes: Iterable[str | None]) -> SetDisc:
    episodes: dict[int, set[int]] = {}
    for code in matched_codes:
        parsed = parse_episode_code(code) if code else None
        if parsed is None:
            continue
        season, numbers = parsed
        episodes.setdefault(season, set()).update(numbers)
    season = job.detected_season
    if season is None and episodes:
        season = max(episodes, key=lambda s: len(episodes[s]))
    return SetDisc(
        job_id=job.id or 0,
        label=(job.volume_label or "").strip(),
        season=season,
        disc_number=job.disc_number,
        tmdb_id=job.tmdb_id,
        outcome=outcome_of(job.state),
        episodes=episodes,
    )


async def set_discs(session, box_set: BoxSet, *, exclude_job: int | None = None) -> list[SetDisc]:
    """The discs linked to the set, oldest first. TV: only those still naming the show."""
    result = await session.execute(
        select(DiscJob)
        .where(DiscJob.box_set_id == box_set.id, DiscJob.history_removed_at.is_(None))
        .order_by(DiscJob.id)
    )
    jobs = [j for j in result.scalars().all() if j.id != exclude_job]
    if box_set.kind == "tv":
        jobs = [j for j in jobs if j.tmdb_id in (None, box_set.tmdb_id)]
    codes: dict[int, list[str]] = {}
    if jobs:
        rows = await session.execute(
            select(DiscTitle.job_id, DiscTitle.matched_episode).where(
                DiscTitle.job_id.in_([j.id for j in jobs]),
                DiscTitle.matched_episode.is_not(None),
            )
        )
        for job_id, code in rows.all():
            codes.setdefault(job_id, []).append(code)
    return [disc_from_job(j, codes.get(j.id or 0, [])) for j in jobs]


# --- the season pre-fill -------------------------------------------------------------


def label_season(
    volume_label: str | None, disc_name: str | None, analysed_season: int | None
) -> int | None:
    """The season the disc label (or MakeMKV's disc name) names, else None.

    Identification's own reading wins when the label names one: it has already
    turned a half-season label ("S45") into the real season.
    """
    _, season, _ = DiscAnalyst._parse_volume_label(volume_label or "")
    if season is None and disc_name:
        _, season = DiscAnalyst._parse_disc_name(disc_name)
    if season is None:
        return None
    return analysed_season if analysed_season is not None else season


_SLUG_RE = re.compile(r"S(\d+)\s*D(\d+)", re.IGNORECASE)


def discdb_season(signal: Any) -> tuple[int | None, int | None]:
    """(season, disc number) TheDiscDB records for the disc, None for what it doesn't."""
    if signal is None:
        return None, None
    seasons = Counter(
        m.season
        for m in getattr(signal, "title_mappings", None) or []
        if getattr(m, "season", None) is not None and getattr(m, "title_type", "") == "Episode"
    )
    slug = _SLUG_RE.search(getattr(signal, "disc_slug", None) or "")
    season = seasons.most_common(1)[0][0] if seasons else (int(slug.group(1)) if slug else None)
    return season, (int(slug.group(2)) if slug else None)


def season_complete(missing: Iterable[int] | None, covered: set[int]) -> bool:
    """Every episode still missing from the library is on a disc ripped under the set.

    ``missing`` None means the season couldn't be compared: never complete.
    """
    if missing is None:
        return False
    return set(missing) <= covered


def next_disc(
    seasons: list[int],
    missing: dict[int, list[int] | None],
    discs: list[SetDisc],
) -> tuple[int, int] | None:
    """(season, disc number) the next disc of the set most likely is, None when done.

    ``missing``: per season, the aired episodes not in the library (None when
    unknown). Episodes on a disc already ripped under the set count as covered.
    The season of the last disc ripped (failed rips aside) is continued while
    it is incomplete; then the next incomplete season after it; then the first.
    """
    live = [d for d in discs if d.outcome != "failed"]
    covered: dict[int, set[int]] = {}
    for disc in live:
        for season, numbers in disc.episodes.items():
            covered.setdefault(season, set()).update(numbers)
    incomplete = [s for s in seasons if not season_complete(missing.get(s), covered.get(s, set()))]
    if not incomplete:
        return None
    last = max((d for d in live if d.season is not None), key=lambda d: d.job_id, default=None)
    if last is not None and last.season in incomplete:
        season = last.season
    elif last is not None:
        season = next((s for s in incomplete if s > (last.season or 0)), incomplete[0])
    else:
        season = incomplete[0]
    return season, next_disc_number(live, season)


def next_disc_number(discs: list[SetDisc], season: int | None) -> int:
    numbers = [
        d.disc_number
        for d in discs
        if d.season == season and d.disc_number and d.outcome != "failed"
    ]
    return max(numbers) + 1 if numbers else 1


def decide_season(
    from_label: int | None,
    from_discdb: int | None,
    upcoming: tuple[int, int] | None,
) -> tuple[int | None, SeasonSource | None]:
    """The season to pre-fill and where it came from: label, TheDiscDB, the set's next."""
    if from_label is not None:
        return from_label, "label"
    if from_discdb is not None:
        return from_discdb, "discdb"
    if upcoming is not None:
        return upcoming[0], "next"
    return None, None


# --- "clearly something else" --------------------------------------------------------


def _discdb(analysis: Any) -> Any:
    return getattr(analysis, "_discdb_signal", None)


def _tmdb(analysis: Any) -> Any:
    return getattr(analysis, "_tmdb_signal", None)


def discdb_names_show(signal: Any, box_set: BoxSet) -> bool | None:
    """Does TheDiscDB's entry name the set's show? None when it can't be told."""
    if signal is None:
        return None
    if getattr(signal, "content_type", None) == ContentType.MOVIE:
        return False
    tmdb_id = getattr(signal, "tmdb_id", None)
    if tmdb_id is not None:
        return tmdb_id == box_set.tmdb_id
    name = getattr(signal, "matched_title", None)
    return same_name(name, box_set.name) if name else None


def not_part_reason(box_set: BoxSet, analysis: Any) -> str | None:
    """Why the disc clearly is not part of a TV set, or None when the set may take it."""
    discdb = _discdb(analysis)
    if discdb is not None and (getattr(discdb, "confidence", 0) or 0) >= DISCDB_STRONG:
        names = discdb_names_show(discdb, box_set)
        if names is True:
            return None  # TheDiscDB knows the disc as this show: label noise can't outvote it
        if names is False:
            kind = " (a film)" if discdb.content_type == ContentType.MOVIE else ""
            return f'TheDiscDB knows this disc as "{discdb.matched_title}"{kind}'

    tmdb_id = getattr(analysis, "tmdb_id", None)
    content_type = getattr(analysis, "content_type", None)
    other = tmdb_id is not None and (
        tmdb_id != box_set.tmdb_id or content_type == ContentType.MOVIE
    )
    if not other:
        return None
    name = getattr(analysis, "tmdb_name", None) or getattr(analysis, "detected_name", None) or ""
    kind = " (a film)" if content_type == ContentType.MOVIE else ""

    if getattr(analysis, "classification_source", None) == "fingerprint_network":
        return f'The disc network knows this disc as "{name}"{kind}'

    signal = _tmdb(analysis)
    strong = (
        signal is not None
        and not getattr(signal, "ambiguous_identity", False)
        and getattr(signal, "tmdb_id", None) == tmdb_id
        and (getattr(signal, "confidence", 0) or 0) >= STRONG_CONFIDENCE
        and (getattr(analysis, "confidence", 0) or 0) >= STRONG_CONFIDENCE
        and not getattr(analysis, "needs_review", False)
        and not getattr(analysis, "identity_unconfirmed", False)
    )
    if strong:
        return f'The disc label reads as "{name}"{kind}'
    return None


def names_show_confidently(box_set: BoxSet, analysis: Any) -> bool:
    """Identification already settled on the set's show, with a season, without doubt."""
    return (
        getattr(analysis, "content_type", None) == ContentType.TV
        and getattr(analysis, "tmdb_id", None) == box_set.tmdb_id
        and getattr(analysis, "detected_season", None) is not None
        and not getattr(analysis, "needs_review", False)
        and not getattr(analysis, "identity_unconfirmed", False)
    )


# --- films ---------------------------------------------------------------------------


def identity_unsure(analysis: Any) -> bool:
    """Identification couldn't settle which title the disc is.

    A review only about which track is the feature (``is_ambiguous_movie``)
    doesn't count: the film itself is known.
    """
    if getattr(analysis, "content_type", None) == ContentType.UNKNOWN:
        return True
    if getattr(analysis, "tmdb_id", None) is None:
        return True
    if getattr(analysis, "identity_unconfirmed", False):
        return True
    signal = _tmdb(analysis)
    if signal is not None and getattr(signal, "ambiguous_identity", False):
        return True
    return bool(getattr(analysis, "needs_review", False)) and not getattr(
        analysis, "is_ambiguous_movie", False
    )


def candidate_ids(analysis: Any) -> list[int]:
    """Every TMDB id identification considered, its own pick first."""
    ids: list[int] = []

    def add(value: Any) -> None:
        if isinstance(value, int) and value not in ids:
            ids.append(value)

    add(getattr(analysis, "tmdb_id", None))
    signal = _tmdb(analysis)
    if signal is not None:
        add(getattr(signal, "tmdb_id", None))
        for group in (getattr(signal, "candidates", None), getattr(signal, "all_candidates", None)):
            for cand in group or []:
                if isinstance(cand, dict):
                    add(cand.get("tmdb_id"))
    discdb = _discdb(analysis)
    if discdb is not None and getattr(discdb, "content_type", None) == ContentType.MOVIE:
        add(getattr(discdb, "tmdb_id", None))
    return ids


def runtime_fits(feature_seconds: int | None, runtime_minutes: int | None) -> bool:
    """The feature's length fits a film's TMDB runtime (same allowances as identification)."""
    if not feature_seconds or not runtime_minutes:
        return False
    minutes = feature_seconds / 60
    return (
        runtime_minutes - MOVIE_RUNTIME_TOLERANCE_MIN
        <= minutes
        <= runtime_minutes + MOVIE_EXTENDED_ALLOWANCE_MIN
    )


@dataclass(frozen=True)
class MoviePick:
    tmdb_id: int
    title: str
    year: int | None
    why: Literal["candidate", "runtime"]


def pick_movie(
    parts: list[dict], have: set[int], analysis: Any, feature_seconds: int | None
) -> MoviePick | None:
    """The set's film an unsure disc most likely is, or None. ``have``: in library or ripped."""
    by_id = {p["tmdb_id"]: p for p in parts}
    in_set = [by_id[i] for i in candidate_ids(analysis) if i in by_id]
    if in_set:
        chosen = next((p for p in in_set if p["tmdb_id"] not in have), in_set[0])
        return MoviePick(
            chosen["tmdb_id"], chosen.get("title") or "", chosen.get("year"), "candidate"
        )
    if getattr(analysis, "content_type", None) not in (ContentType.MOVIE, ContentType.UNKNOWN):
        return None
    fits = [
        p
        for p in parts
        if p["tmdb_id"] not in have and runtime_fits(feature_seconds, p.get("runtime"))
    ]
    if len(fits) == 1:
        return MoviePick(
            fits[0]["tmdb_id"], fits[0].get("title") or "", fits[0].get("year"), "runtime"
        )
    return None


# --- reading the library ---------------------------------------------------------------


def find_show_scan(root: Path, box_set: BoxSet) -> ShowScan | None:
    """The set's show folder(s) in the TV library: by ``{tmdb-N}`` tag, else by name (and year)."""
    found: ShowScan | None = None
    with os.scandir(root) as entries:
        folders = sorted(
            (e for e in entries if not e.name.startswith(".") and e.is_dir(follow_symlinks=False)),
            key=lambda e: e.name.lower(),
        )
    for entry in folders:
        name, year, tmdb_id = library_gaps.parse_show_folder(entry.name)
        if tmdb_id is not None:
            if tmdb_id != box_set.tmdb_id:
                continue
        elif not same_name(name, box_set.name) or (
            year is not None and box_set.year is not None and year != box_set.year
        ):
            continue
        episodes = library_gaps.scan_show_folder(Path(entry.path))
        if found is None:
            found = ShowScan(
                folder=entry.name,
                name=box_set.name,
                year=box_set.year,
                tmdb_id=box_set.tmdb_id,
                episodes=episodes,
            )
        else:
            for season, numbers in episodes.items():
                found.episodes.setdefault(season, set()).update(numbers)
    return found


def movies_in_library(root: Path, parts: list[dict]) -> dict[int, str]:
    """tmdb_id -> the folder (or file) in the movie library holding that film.

    Matched by a ``{tmdb-N}``/``[tmdbid-N]`` tag, else by title and year
    ("Title (Year)"), one level deep.
    """
    by_id = {p["tmdb_id"]: p for p in parts}
    found: dict[int, str] = {}
    with os.scandir(root) as entries:
        names = sorted(e.name for e in entries if not e.name.startswith("."))
    for entry_name in names:
        stem = Path(entry_name).stem if is_importable_video(entry_name) else entry_name
        title, year, tmdb_id = library_gaps.parse_show_folder(stem)
        if tmdb_id is not None:
            if tmdb_id in by_id:
                found.setdefault(tmdb_id, entry_name)
            continue
        for part in parts:
            if part["tmdb_id"] in found:
                continue
            if same_name(title, part.get("title")) and (
                year is None or part.get("year") is None or year == part.get("year")
            ):
                found[part["tmdb_id"]] = entry_name
                break
    return found


# --- progress ------------------------------------------------------------------------


@dataclass
class TvSeason:
    season_number: int
    status: str  # library_gaps.SeasonStatus
    aired: int | None
    in_library: int
    missing: list[MissingEpisode]
    discs: list[SetDisc]
    # Episodes on discs ripped under the set that aren't in the library yet.
    pending: list[int]
    reason: str | None = None


@dataclass
class TvProgress:
    seasons: list[TvSeason]
    in_library: int
    aired: int | None
    upcoming: tuple[int, int] | None
    complete: bool
    folder: str | None
    reason: str | None = None


def build_tv_progress(
    box_set: BoxSet,
    scan: ShowScan | None,
    details: dict | None,
    source: RosterSource | None,
    hints: HintMap,
    discs: list[SetDisc],
    today: date,
    *,
    always_fetch_rosters: bool = False,
    reason: str | None = None,
) -> TvProgress:
    """A TV set against the library and TMDB. Never raises for a TMDB problem."""
    show = scan or ShowScan(
        folder="", name=box_set.name, year=box_set.year, tmdb_id=box_set.tmdb_id, episodes={}
    )
    show.tmdb_id = box_set.tmdb_id
    gaps = None
    if details and source is not None and box_set.tmdb_id is not None:
        try:
            gaps = library_gaps.compare_show(
                show, details, source, hints, today, always_fetch_rosters=always_fetch_rosters
            )
        except Exception:  # noqa: BLE001 - shown as "couldn't compare"
            logger.warning("Box set %s: couldn't compare with TMDB", box_set.id, exc_info=True)
            reason = reason or "Couldn't compare with TMDB"
    elif reason is None:
        reason = "Couldn't load the show from TMDB"
    by_season = {s.season_number: s for s in gaps.seasons} if gaps else {}
    known = set(by_season) | set(show.episodes) | {d.season for d in discs if d.season}
    numbers = seasons_in_range(box_set, known)

    seasons: list[TvSeason] = []
    missing_map: dict[int, list[int] | None] = {}
    for number in numbers:
        compared = by_season.get(number)
        present = set(compared.present if compared else show.episodes.get(number, set()))
        season_discs = [d for d in discs if d.season == number]
        on_discs = set().union(
            *(d.episodes.get(number, set()) for d in season_discs if d.outcome != "failed")
        )
        if compared is not None and compared.episode_count is not None:
            aired = compared.episode_count
            missing = compared.missing
            in_library = aired - len(missing)
            missing_map[number] = [m.episode_number for m in missing]
            status = compared.status
        else:
            aired = None
            missing = []
            in_library = len(present)
            missing_map[number] = None
            status = "unchecked"
        seasons.append(
            TvSeason(
                season_number=number,
                status=status,
                aired=aired,
                in_library=in_library,
                missing=missing,
                discs=season_discs,
                pending=sorted(on_discs - present),
                reason=compared.reason if compared else None,
            )
        )
    known_aired = [s.aired for s in seasons if s.aired is not None]
    complete = bool(seasons) and all(
        s.aired is not None and not s.missing and s.status != "unchecked" for s in seasons
    )
    return TvProgress(
        seasons=seasons,
        in_library=sum(s.in_library for s in seasons),
        aired=sum(known_aired) if known_aired else None,
        upcoming=None if complete else next_disc(numbers, missing_map, discs),
        complete=complete,
        folder=scan.folder if scan else None,
        reason=reason,
    )


@dataclass
class MoviePart:
    tmdb_id: int
    title: str
    year: int | None
    runtime: int | None
    in_library: bool
    library_name: str | None
    added_by_job: int | None
    discs: list[SetDisc]


@dataclass
class MovieProgress:
    parts: list[MoviePart]
    in_library: int
    complete: bool
    reason: str | None = None


def build_movie_progress(
    parts: list[dict],
    library: dict[int, str] | None,
    added: dict[int, tuple[int, bool]],
    discs: list[SetDisc],
    *,
    reason: str | None = None,
) -> MovieProgress:
    """A movie set against the library.

    ``library``: films found in the movie library (None when it couldn't be
    read). ``added``: tmdb_id -> (newest job that added it, its files still
    exist). A film is in the library when found there or when the job that
    added it left files that still exist.
    """
    out: list[MoviePart] = []
    for part in parts:
        tmdb_id = part["tmdb_id"]
        name = (library or {}).get(tmdb_id)
        job_id, files_exist = added.get(tmdb_id, (None, False))
        out.append(
            MoviePart(
                tmdb_id=tmdb_id,
                title=part.get("title") or "",
                year=part.get("year"),
                runtime=part.get("runtime"),
                in_library=name is not None or (job_id is not None and files_exist),
                library_name=name,
                added_by_job=job_id,
                discs=[d for d in discs if d.tmdb_id == tmdb_id],
            )
        )
    have = sum(1 for p in out if p.in_library)
    return MovieProgress(
        parts=out, in_library=have, complete=bool(out) and have == len(out), reason=reason
    )


# --- with the database, the library and TMDB ---------------------------------------------


async def active_set(session) -> BoxSet | None:
    result = await session.execute(
        select(BoxSet).where(BoxSet.finished_at.is_(None)).order_by(BoxSet.id.desc())
    )
    found = result.scalars().first()
    return found if isinstance(found, BoxSet) else None


async def _show_namespace(session, tmdb_id: int | None, default: str) -> str:
    from app.models.show_ordering import ShowOrderingPreference

    ordering = default or "aired"
    if tmdb_id is not None:
        pref = await session.get(ShowOrderingPreference, tmdb_id)
        if pref is not None and getattr(pref, "ordering", None):
            ordering = pref.ordering
    return "tvdb" if ordering == "tvdb" else "tmdb"


def _clean_root(value: str | None) -> str:
    return (value or "").strip().strip('"')


async def tv_progress(
    session, box_set: BoxSet, discs: list[SetDisc], hints: HintMap | None = None
) -> TvProgress:
    """A TV set's progress: the show's folder in the TV library against TMDB."""
    from app.api.library_routes import TmdbRosterSource
    from app.matcher.tmdb_client import fetch_show_details
    from app.services.config_service import get_config

    config = await get_config()
    namespace = await _show_namespace(
        session, box_set.tmdb_id, getattr(config, "episode_ordering_preference", "aired")
    )
    root = _clean_root(config.library_tv_path)
    reason = None if root else "No TV library folder is set"
    scan = None
    if root:
        try:
            scan = await asyncio.to_thread(find_show_scan, Path(root).expanduser(), box_set)
        except OSError as e:
            logger.warning("Box set: couldn't read the TV library: %s", type(e).__name__)
            reason = "Couldn't read the TV library folder"
    api_key = config.tmdb_api_key or ""
    details = None
    if api_key and box_set.tmdb_id is not None:
        details = await asyncio.to_thread(fetch_show_details, box_set.tmdb_id)
    elif not api_key:
        reason = reason or "No TMDB API key is set"
    source = (
        TmdbRosterSource(api_key, {box_set.tmdb_id: namespace})
        if api_key and box_set.tmdb_id is not None
        else None
    )
    return await asyncio.to_thread(
        build_tv_progress,
        box_set,
        scan,
        details,
        source,
        hints or {},
        discs,
        date.today(),
        always_fetch_rosters=namespace == "tvdb",
        reason=reason,
    )


async def _added_movies(session, ids: list[int]) -> dict[int, tuple[int, bool]]:
    """tmdb_id -> (newest completed movie job of it, whether its files still exist)."""
    if not ids:
        return {}
    result = await session.execute(
        select(DiscJob.tmdb_id, DiscJob.id, DiscJob.final_path)
        .where(
            DiscJob.tmdb_id.in_(ids),
            DiscJob.content_type == ContentType.MOVIE,
            DiscJob.state == JobState.COMPLETED,
            DiscJob.history_removed_at.is_(None),
        )
        .order_by(DiscJob.id.desc())
    )
    rows = [tuple(r) for r in result.all()]

    def check() -> dict[int, tuple[int, bool]]:
        added: dict[int, tuple[int, bool]] = {}
        for tmdb_id, job_id, final_path in rows:
            if tmdb_id in added:
                continue
            exists = False
            if final_path:
                try:
                    exists = Path(final_path).exists()
                except OSError:
                    exists = False
            added[tmdb_id] = (job_id, exists)
        return added

    return await asyncio.to_thread(check)


async def movie_progress(session, box_set: BoxSet, discs: list[SetDisc]) -> MovieProgress:
    from app.services.config_service import get_config

    parts = set_movies(box_set)
    config = await get_config()
    root = _clean_root(config.library_movies_path)
    library: dict[int, str] | None = None
    reason = None if root else "No movie library folder is set"
    if root:
        try:
            library = await asyncio.to_thread(movies_in_library, Path(root).expanduser(), parts)
        except OSError as e:
            logger.warning("Box set: couldn't read the movie library: %s", type(e).__name__)
            reason = "Couldn't read the movie library folder"
    added = await _added_movies(session, [p["tmdb_id"] for p in parts])
    return build_movie_progress(parts, library, added, discs, reason=reason)


# --- the identification hook -------------------------------------------------------------


def _label_disc_number(volume_label: str | None, disc_name: str) -> int | None:
    from app.services.identification_coordinator import _disc_number

    number, _ = _disc_number(volume_label, disc_name)
    return number


def _note(box_set: BoxSet, outcome: str, **fields: Any) -> str:
    return json.dumps(
        {"set_id": box_set.id, "set_name": box_set.name, "outcome": outcome, **fields}
    )


async def _tv_identity(
    session, box_set: BoxSet, job: DiscJob, analysis: Any, disc_name: str
) -> ManualIdentity | None:
    reason = not_part_reason(box_set, analysis)
    discs = await set_discs(session, box_set, exclude_job=job.id)
    from_label = label_season(
        job.volume_label, disc_name, getattr(analysis, "detected_season", None)
    )
    discdb = _discdb(analysis)
    dd_season, dd_disc = (
        discdb_season(discdb) if discdb_names_show(discdb, box_set) else (None, None)
    )
    upcoming = None
    if from_label is None and dd_season is None:
        upcoming = (await tv_progress(session, box_set, discs)).upcoming
    season, season_source = decide_season(from_label, dd_season, upcoming)

    label_disc = _label_disc_number(job.volume_label, disc_name)
    disc_number: int | None = None
    if label_disc is None:
        if dd_disc is not None and season_source == "discdb":
            disc_number = dd_disc
        elif season_source == "next" and upcoming is not None:
            disc_number = upcoming[1]
        elif season is not None:
            disc_number = next_disc_number(discs, season)

    common = {"season": season, "season_source": season_source, "disc_number": disc_number}
    if reason:
        job.box_set_json = _note(box_set, "not_part", reason=reason, **common)
        logger.info("Job %s: not taken by box set %s: %s", job.id, box_set.id, reason)
        return None

    job.box_set_id = box_set.id
    if names_show_confidently(box_set, analysis) and label_disc is not None:
        job.box_set_json = _note(
            box_set,
            "linked",
            season=analysis.detected_season,
            season_source=season_source if season == analysis.detected_season else None,
            disc_number=label_disc,
            reason=None,
        )
        return None

    job.box_set_json = _note(box_set, "applied", reason=None, **common)
    logger.info(
        "Job %s: box set %s supplies %s season %s (%s), disc %s",
        job.id,
        box_set.id,
        box_set.name,
        season,
        season_source,
        disc_number,
    )
    return ManualIdentity(
        title=box_set.name,
        content_type=ContentType.TV.value,
        season=season,
        tmdb_id=box_set.tmdb_id,
        disc_number=disc_number,
        source=SOURCE,
    )


RUNTIME_PICK_REASON = "Named by the set from its length. Check it before adding."


async def _movie_identity(
    session, box_set: BoxSet, job: DiscJob, analysis: Any
) -> ManualIdentity | None:
    parts = set_movies(box_set)
    ids = {p["tmdb_id"] for p in parts}
    tmdb_id = getattr(analysis, "tmdb_id", None)
    content_type = getattr(analysis, "content_type", None)
    if content_type == ContentType.MOVIE and tmdb_id in ids and not identity_unsure(analysis):
        job.box_set_id = box_set.id
        job.box_set_json = _note(box_set, "linked", reason=None)
        return None
    if not identity_unsure(analysis):
        return None  # a confidently identified title outside the set is left alone

    discs = await set_discs(session, box_set, exclude_job=job.id)
    progress = await movie_progress(session, box_set, discs)
    have = {p.tmdb_id for p in progress.parts if p.in_library}
    have |= {d.tmdb_id for d in discs if d.outcome != "failed" and d.tmdb_id is not None}
    titles = getattr(analysis, "titles", None) or []
    feature = max((getattr(t, "duration_seconds", 0) or 0 for t in titles), default=0)
    pick = pick_movie(parts, have, analysis, feature)
    if pick is None:
        return None
    job.box_set_id = box_set.id
    job.box_set_json = _note(box_set, "applied", reason=None, picked_by=pick.why)
    logger.info(
        "Job %s: box set %s supplies film %s (%s)", job.id, box_set.id, pick.tmdb_id, pick.why
    )
    return ManualIdentity(
        title=pick.title,
        content_type=ContentType.MOVIE.value,
        tmdb_id=pick.tmdb_id,
        source=SOURCE,
        # Nothing but the runtime says which film this is: rip it, but hold it
        # for review before it is added to the library.
        review_reason=RUNTIME_PICK_REASON if pick.why == "runtime" else None,
    )


async def identity_for_disc(
    session, job: DiscJob, analysis: Any, disc_name: str = ""
) -> ManualIdentity | None:
    """The identity the active set gives a freshly identified disc, or None.

    May set ``job.box_set_id`` / ``job.box_set_json`` (committed with the rest
    of identification). With no active set it touches nothing. Never raises:
    a problem here must not fail identification.
    """
    try:
        box_set = await active_set(session)
    except Exception:  # noqa: BLE001
        logger.warning("Box set: couldn't read the active set", exc_info=True)
        return None
    if box_set is None:
        return None
    try:
        if box_set.kind == "tv":
            return await _tv_identity(session, box_set, job, analysis, disc_name or "")
        return await _movie_identity(session, box_set, job, analysis)
    except Exception:  # noqa: BLE001
        logger.warning("Box set: couldn't check job %s against the set", job.id, exc_info=True)
        return None
