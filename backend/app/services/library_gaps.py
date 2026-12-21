"""What each TV show in the library is missing, and which disc holds it.

Three parts, kept apart so each can be tested without a server:

- ``scan_tv_library`` walks the TV library (``<root>/Show (Year) {tmdb-N}/Season
  01/Show - S01E03.mkv``) and reads which episodes each show folder holds. It
  only reads names: no file is opened.
- ``build_report`` compares that with the season rosters a ``RosterSource``
  gives (TMDB through Engram's own cached clients in production, a stub in
  tests) and attaches the disc hints.
- ``disc_hints_from_titles`` turns Engram's own rip history (every job,
  cancelled and failed ones too, whose track was matched to an episode) into
  "this disc holds that episode".

Rules:

- Only a show folder carrying a ``{tmdb-N}`` (Plex) or ``[tmdbid-N]``
  (Jellyfin) tag can be compared; others are listed as not checked.
- Specials (season 0) are left out unless the library already has some.
- Episodes that have not aired yet are not missing.
- A season the library has nothing of is reported as ``not_started``.
- A combined file (``S01E01-E02`` or ``S01E01E02``) counts for every episode
  it names.
"""

from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Literal, Protocol

from app.core.episode_codes import parse_episode_code
from app.core.media_formats import is_importable_video

# Folders under a show that hold extras rather than episodes (Engram's own
# "Extras" plus the Plex/Jellyfin extras folder names). Compared case-blind.
EXTRAS_FOLDERS = frozenset(
    {
        "extras",
        "behind the scenes",
        "deleted scenes",
        "featurettes",
        "interviews",
        "scenes",
        "shorts",
        "trailers",
        "other",
    }
)

_TMDB_TAG_RE = re.compile(r"\{tmdb-(\d+)\}|\[tmdbid-(\d+)\]", re.IGNORECASE)
_ANY_TAG_RE = re.compile(r"\{[^{}]*\}|\[[^\[\]]*\]")
_YEAR_RE = re.compile(r"\((\d{4})\)")
# An episode code anywhere in a file name, not glued to other letters or digits,
# so "Show - S01E03 - Title.mkv" and "Show - S01E01-E02.mkv" both read.
_CODE_IN_NAME_RE = re.compile(r"(?<![A-Za-z0-9])(S\d{1,3}(?:-?E\d{1,4})+)(?![A-Za-z0-9])", re.I)

# After this many shows in a row fail at TMDB, the rest of the scan doesn't ask:
# TMDB is down, and each try would wait out its own retries.
TMDB_FAILURES_BEFORE_GIVING_UP = 2


@dataclass
class ShowScan:
    """One show folder in the library and the episodes found in it."""

    folder: str
    name: str
    year: int | None
    tmdb_id: int | None
    # season -> episode numbers present
    episodes: dict[int, set[int]] = field(default_factory=dict)


@dataclass(frozen=True)
class DiscHint:
    """A disc Engram has seen that holds an episode."""

    job_id: int
    volume_label: str
    disc_number: int | None
    source: Literal["history"] = "history"


@dataclass
class MissingEpisode:
    episode_number: int
    name: str
    discs: list[DiscHint]
    # The episode's code on the show's discs ("S03E07"), when the discs number
    # it differently from the library (see app.core.disc_numbering).
    disc_code: str | None = None


SeasonStatus = Literal["complete", "gaps", "not_started", "unchecked"]
ShowStatus = Literal["checked", "not_checked", "unavailable"]


@dataclass
class SeasonGaps:
    season_number: int
    status: SeasonStatus
    present: list[int]
    missing: list[MissingEpisode]
    # Episodes aired so far (None when the roster couldn't be read).
    episode_count: int | None
    # Episodes in the library the roster doesn't list (other numbering, a typo).
    not_in_roster: list[int]
    reason: str | None = None


@dataclass
class ShowGaps:
    folder: str
    name: str
    year: int | None
    tmdb_id: int | None
    status: ShowStatus
    reason: str | None
    present_count: int
    episode_count: int | None
    missing_count: int
    seasons: list[SeasonGaps]
    # The episode order the show's files are numbered in (the show's ordering
    # setting): "aired" and "tvdb" are compared in that numbering; any other
    # order (e.g. "dvd") is still compared with the aired order.
    numbering: str = "aired"
    # TMDB's name for the show's disc order ("Blu-Ray Order"), set when a
    # missing episode carries a ``disc_code``.
    disc_order: str | None = None


class RosterSource(Protocol):
    """Where the rosters come from. Both calls are synchronous (run off the loop)."""

    def show(self, tmdb_id: int) -> dict | None:
        """TMDB show details (``seasons``, ``last_episode_to_air``), None on failure."""

    def season(self, tmdb_id: int, season: int) -> list[dict]:
        """A season's episodes (``episode_number``, ``name``, ``air_date``); [] on failure."""


# --- Reading the library -------------------------------------------------------


def parse_show_folder(folder: str) -> tuple[str, int | None, int | None]:
    """``"Game of Thrones (2011) {tmdb-1399}"`` -> ``("Game of Thrones", 2011, 1399)``."""
    tag = _TMDB_TAG_RE.search(folder)
    tmdb_id = int(tag.group(1) or tag.group(2)) if tag else None
    year_match = _YEAR_RE.search(folder)
    year = int(year_match.group(1)) if year_match else None
    name = _YEAR_RE.sub("", _ANY_TAG_RE.sub("", folder))
    name = re.sub(r"\s+", " ", name).strip(" -") or folder
    return name, year, tmdb_id


def episodes_in_name(file_name: str) -> tuple[int, list[int]] | None:
    """The season and episodes a library file name holds, or None.

    ``"Show - S01E01E02.mkv"`` -> ``(1, [1, 2])``. The code goes through the
    canonical ``parse_episode_code`` so ranges and run-on forms read the same way
    the rest of Engram reads them.
    """
    match = _CODE_IN_NAME_RE.search(Path(file_name).stem)
    if not match:
        return None
    return parse_episode_code(match.group(1))


def _is_hidden(name: str) -> bool:
    return name.startswith(".")


def scan_show_folder(path: Path) -> dict[int, set[int]]:
    """Episodes present under one show folder, by season.

    ``os.walk`` without following links: one listing per folder (cheap over NFS)
    and a symlink can't lead the walk outside the library.
    """
    found: dict[int, set[int]] = {}
    for _dirpath, dirnames, filenames in os.walk(path, followlinks=False):
        dirnames[:] = [
            d for d in dirnames if not _is_hidden(d) and d.strip().lower() not in EXTRAS_FOLDERS
        ]
        for file_name in filenames:
            if not is_importable_video(file_name):
                continue
            parsed = episodes_in_name(file_name)
            if parsed is None:
                continue
            season, episodes = parsed
            found.setdefault(season, set()).update(episodes)
    return found


def scan_tv_library(root: Path) -> list[ShowScan]:
    """Every show folder directly under ``root``, with the episodes it holds."""
    shows: list[ShowScan] = []
    with os.scandir(root) as entries:
        folders = sorted(
            (e for e in entries if not _is_hidden(e.name) and e.is_dir(follow_symlinks=False)),
            key=lambda e: e.name.lower(),
        )
    for entry in folders:
        name, year, tmdb_id = parse_show_folder(entry.name)
        episodes = scan_show_folder(Path(entry.path))
        if not episodes:
            continue
        shows.append(
            ShowScan(folder=entry.name, name=name, year=year, tmdb_id=tmdb_id, episodes=episodes)
        )
    return shows


# --- Disc hints from history -----------------------------------------------------

HintMap = dict[tuple[int, int, int], list[DiscHint]]  # (tmdb_id, season, episode) -> discs

MAX_DISCS_PER_EPISODE = 3


def disc_hints_from_titles(
    rows: Iterable[tuple[int, int, str, int | None, str | None, str]],
    namespace_for: Callable[[int], str],
) -> HintMap:
    """Map each (show, season, episode) to the discs whose tracks were matched to it.

    ``rows`` are ``(tmdb_id, job_id, volume_label, disc_number, matched_episode,
    job_namespace)``, newest job first. A job numbered in another catalogue
    than the one the show is compared in is skipped, since its codes may name
    other episodes. One label per disc (the newest job), at most three per
    episode.
    """
    hints: HintMap = {}
    for tmdb_id, job_id, volume_label, disc_number, matched_episode, namespace in rows:
        if (namespace or "tmdb") != namespace_for(tmdb_id):
            continue
        parsed = parse_episode_code(matched_episode)
        if parsed is None:
            continue
        season, episodes = parsed
        label = (volume_label or "").strip()
        for episode in episodes:
            discs = hints.setdefault((tmdb_id, season, episode), [])
            if len(discs) >= MAX_DISCS_PER_EPISODE:
                continue
            if any(d.job_id == job_id or (label and d.volume_label == label) for d in discs):
                continue
            discs.append(DiscHint(job_id=job_id, volume_label=label, disc_number=disc_number))
    return hints


# --- Comparing ---------------------------------------------------------------------


def _aired(air_date: object, today: date) -> bool:
    return isinstance(air_date, str) and bool(air_date) and air_date[:10] <= today.isoformat()


def aired_episode_counts(details: dict, today: date) -> dict[int, int]:
    """Season -> episodes aired so far, from TMDB show details."""
    last = details.get("last_episode_to_air") or {}
    last_season = last.get("season_number")
    last_episode = last.get("episode_number")
    counts: dict[int, int] = {}
    for season in details.get("seasons") or []:
        number = season.get("season_number")
        count = season.get("episode_count") or 0
        if not isinstance(number, int) or count <= 0:
            continue
        if not _aired(season.get("air_date"), today):
            continue
        if isinstance(last_season, int) and isinstance(last_episode, int):
            if number > last_season and number != 0:
                continue
            if number == last_season:
                count = min(count, last_episode)
        counts[number] = count
    return counts


def _roster_numbers(roster: list[dict], today: date) -> tuple[list[int], dict[int, str]]:
    """Aired episode numbers and their names. An episode without a date is unaired."""
    numbers: list[int] = []
    names: dict[int, str] = {}
    for episode in roster:
        number = episode.get("episode_number")
        if not isinstance(number, int):
            continue
        if not _aired(episode.get("air_date"), today):
            continue
        numbers.append(number)
        names[number] = episode.get("name") or ""
    return sorted(set(numbers)), names


def _unchecked_seasons(scan: ShowScan, reason: str | None = None) -> list[SeasonGaps]:
    return [
        SeasonGaps(
            season_number=season,
            status="unchecked",
            present=sorted(episodes),
            missing=[],
            episode_count=None,
            not_in_roster=[],
            reason=reason,
        )
        for season, episodes in sorted(scan.episodes.items())
    ]


def _not_compared(scan: ShowScan, status: ShowStatus, reason: str) -> ShowGaps:
    return ShowGaps(
        folder=scan.folder,
        name=scan.name,
        year=scan.year,
        tmdb_id=scan.tmdb_id,
        status=status,
        reason=reason,
        present_count=sum(len(e) for e in scan.episodes.values()),
        episode_count=None,
        missing_count=0,
        seasons=_unchecked_seasons(scan),
    )


def compare_show(
    scan: ShowScan,
    details: dict,
    source: RosterSource,
    hints: HintMap,
    today: date,
    *,
    always_fetch_rosters: bool = False,
) -> ShowGaps:
    """One show against its rosters. ``scan.tmdb_id`` is set and ``details`` loaded.

    A season's roster is only fetched when the counts say something is missing
    (or ``always_fetch_rosters``, for a show numbered by TheTVDB, whose seasons
    TMDB's counts don't describe). When a roster can't be read the season falls
    back to TMDB's count (episodes 1..N, no names) for TMDB numbering, or is
    reported unchecked.
    """
    assert scan.tmdb_id is not None
    tmdb_id = scan.tmdb_id
    counts = aired_episode_counts(details, today)
    numbers = set(counts) | set(scan.episodes)
    if 0 not in scan.episodes:
        numbers.discard(0)

    seasons: list[SeasonGaps] = []
    present_total = 0
    roster_total = 0
    for number in sorted(numbers):
        present = scan.episodes.get(number, set())
        count = counts.get(number)
        expected: list[int] | None = list(range(1, count + 1)) if count else None
        names: dict[int, str] = {}
        reason: str | None = None

        needs_roster = always_fetch_rosters or (
            present and (expected is None or not set(expected) <= present)
        )
        if needs_roster:
            try:
                roster = source.season(tmdb_id, number)
            except Exception:  # noqa: BLE001 - treated like an empty roster
                roster = []
            if roster:
                expected, names = _roster_numbers(roster, today)
            elif always_fetch_rosters:
                expected = None
                reason = "Couldn't load this season's episodes"
            elif expected is not None:
                reason = "Episode names unavailable; compared by episode count"
            else:
                reason = "Couldn't load this season's episodes"

        if expected is None:
            seasons.append(
                SeasonGaps(
                    season_number=number,
                    status="unchecked",
                    present=sorted(present),
                    missing=[],
                    episode_count=None,
                    not_in_roster=[],
                    reason=reason or "TMDB lists no aired episodes for this season",
                )
            )
            present_total += len(present)
            roster_total += len(present)
            continue

        expected_set = set(expected)
        missing = [
            MissingEpisode(
                episode_number=episode,
                name=names.get(episode, ""),
                discs=list(hints.get((tmdb_id, number, episode), [])),
            )
            for episode in expected
            if episode not in present
        ]
        if not present:
            status: SeasonStatus = "not_started"
        elif missing:
            status = "gaps"
        else:
            status = "complete"
        seasons.append(
            SeasonGaps(
                season_number=number,
                status=status,
                present=sorted(present),
                missing=missing,
                episode_count=len(expected),
                not_in_roster=sorted(present - expected_set),
                reason=reason,
            )
        )
        present_total += len(present & expected_set)
        roster_total += len(expected)

    return ShowGaps(
        folder=scan.folder,
        name=scan.name,
        year=scan.year,
        tmdb_id=tmdb_id,
        status="checked",
        reason=None,
        present_count=present_total,
        episode_count=roster_total,
        missing_count=sum(len(s.missing) for s in seasons),
        seasons=seasons,
    )


def add_disc_numbers(show: ShowGaps, label: str, codes: Mapping[str, str]) -> None:
    """Give each missing episode its number on the show's discs, where it differs.

    ``codes`` maps a library code to the disc's code ("S03E06" -> "S03E07").
    A show with no missing episode renumbered is left as it was.
    """
    found = False
    for season in show.seasons:
        for missing in season.missing:
            code = codes.get(f"S{season.season_number:02d}E{missing.episode_number:02d}")
            if code:
                missing.disc_code = code
                found = True
    if found:
        show.disc_order = label


def build_report(
    scans: list[ShowScan],
    source: RosterSource | None,
    hints: HintMap,
    today: date,
    *,
    unavailable_reason: str | None = None,
    tvdb_shows: frozenset[int] = frozenset(),
) -> list[ShowGaps]:
    """Compare every scanned show. Never raises for a TMDB problem.

    ``source`` None (or ``unavailable_reason``) means no roster can be read at
    all, e.g. no TMDB key: every show is listed with what is present.
    """
    report: list[ShowGaps] = []
    failures_in_a_row = 0
    gave_up = False
    for scan in scans:
        if scan.tmdb_id is None:
            report.append(_not_compared(scan, "not_checked", "No {tmdb-N} id in the folder name"))
            continue
        if source is None or unavailable_reason:
            report.append(
                _not_compared(scan, "unavailable", unavailable_reason or "TMDB isn't set up")
            )
            continue
        if gave_up:
            report.append(_not_compared(scan, "unavailable", "Couldn't reach TMDB"))
            continue
        try:
            details = source.show(scan.tmdb_id)
        except Exception:  # noqa: BLE001 - a TMDB problem must not fail the whole page
            details = None
        if not details:
            failures_in_a_row += 1
            gave_up = failures_in_a_row >= TMDB_FAILURES_BEFORE_GIVING_UP
            report.append(_not_compared(scan, "unavailable", "Couldn't load the show from TMDB"))
            continue
        failures_in_a_row = 0
        try:
            report.append(
                compare_show(
                    scan,
                    details,
                    source,
                    hints,
                    today,
                    always_fetch_rosters=scan.tmdb_id in tvdb_shows,
                )
            )
        except Exception:  # noqa: BLE001 - same: one show's oddity must not fail the page
            report.append(_not_compared(scan, "unavailable", "Couldn't compare with TMDB"))
    return report
