"""Edit a disc's record after it was filed: plan the file moves, then do them.

Two kinds of edit, both from History:

- **identity**: the disc was filed as the wrong movie, show or season. Every
  filed track is renamed to the path the organizer would have produced for the
  right identity.
- **track**: one track was filed as the wrong thing. It becomes another
  episode, the movie (with an edition), or an extra.

An edit is two steps. ``plan_identity_change`` / ``plan_track_change`` look at
the record and the library and return a ``Plan``: every file move (from, to),
every record change, and every problem, in words. They change nothing.
``apply_moves`` then carries out exactly that plan's moves, refusing to
overwrite anything, and rolls back the moves it already made when one fails.
The caller re-plans and compares the plan's ``token`` before applying, so what
is applied is what the person saw.

Naming is never decided here: targets come from the organizer's own naming
functions (``tv_episode_destination``, ``tv_extra_destination``,
``movie_destination``, ``movie_extras_dir``), so an edited file lands exactly
where a fresh organize would have put it.

Rules: never overwrite a file, never delete media, every source and target must
resolve inside a configured library root, and a folder is removed only when an
edit left it completely empty.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

from app.core.episode_codes import format_episode_code, parse_episode_code
from app.core.media_formats import IMPORTABLE_VIDEO_EXTENSIONS, library_suffix
from app.core.organizer import (
    _existing_media,
    move_media_file,
    movie_destination,
    movie_extras_dir,
    next_free_movie_extra,
    tv_episode_destination,
    tv_extra_destination,
)

# Files a media server or a person keeps beside a video, named after it:
# "Show - S01E01.en.srt", "Show - S01E01.nfo", "Show - S01E01-thumb.jpg".
# Engram's organizer writes none of these itself; they are moved with the video
# so a rename does not strand them.
SIDECAR_EXTENSIONS = frozenset(
    {
        ".srt",
        ".ass",
        ".ssa",
        ".sub",
        ".idx",
        ".sup",
        ".vtt",
        ".nfo",
        ".jpg",
        ".jpeg",
        ".png",
        ".webp",
        ".tbn",
    }
)
# What may sit between the video's stem and a sidecar's extension: language and
# flag parts (".en", ".en.forced", ".eng.sdh") or a media-server tag ("-thumb",
# "-poster"). Letters only, so "Show - S01E01-E02.mkv" is never a sidecar of
# "Show - S01E01.mkv".
_SIDECAR_MIDDLE = re.compile(r"^(?:(?:\.[A-Za-z]{1,12})*|-[A-Za-z]{1,12})$")

ProblemCode = Literal[
    "target_exists",
    "source_missing",
    "cross_device",
    "nothing_to_change",
    "outside_library",
    "not_filed",
    "duplicate_target",
    "invalid_request",
    "not_configured",
]


@dataclass(frozen=True)
class TrackInfo:
    """What the planner needs to know about one track (a ``DiscTitle``)."""

    title_id: int
    title_index: int
    organized_to: str | None
    matched_episode: str | None
    is_extra: bool
    edition: str | None
    filed: bool
    episode_ordering: str | None = None


@dataclass(frozen=True)
class JobInfo:
    """What the planner needs to know about the disc (a ``DiscJob``)."""

    job_id: int
    content_type: str  # "tv" | "movie" | "unknown"
    title: str  # the name the organizer files under (detected title or label)
    tmdb_name: str | None
    tmdb_id: int | None
    year: int | None
    season: int | None
    disc_number: int
    episode_namespace: str | None
    tracks: tuple[TrackInfo, ...]


@dataclass(frozen=True)
class Roots:
    """The configured library roots, and the naming config the organizer reads."""

    tv: Path | None
    movies: Path | None
    cfg: Any = None

    def all(self) -> list[Path]:
        return [r for r in (self.tv, self.movies) if r is not None]


@dataclass(frozen=True)
class IdentityChange:
    """The disc's right identity."""

    title: str
    content_type: str
    tmdb_id: int | None = None
    year: int | None = None
    season: int | None = None


@dataclass(frozen=True)
class TrackChange:
    """One track's right assignment."""

    title_id: int
    kind: Literal["episode", "extra", "movie"]
    episode_code: str | None = None
    edition: str | None = None


@dataclass(frozen=True)
class Move:
    title_id: int | None
    role: Literal["media", "sidecar"]
    source: str
    target: str


@dataclass(frozen=True)
class Problem:
    code: ProblemCode
    message: str
    blocking: bool = True
    title_id: int | None = None
    path: str | None = None


@dataclass(frozen=True)
class RecordChange:
    """One field of the record that the edit changes. ``title_id`` None = the disc."""

    title_id: int | None
    field: str
    before: Any
    after: Any


@dataclass
class Plan:
    job_id: int
    kind: Literal["identity", "track"]
    summary: str
    moves: list[Move] = field(default_factory=list)
    changes: list[RecordChange] = field(default_factory=list)
    problems: list[Problem] = field(default_factory=list)
    # Folders a move leaves behind, removed after the edit only if empty.
    folders_to_tidy: list[str] = field(default_factory=list)
    token: str = ""

    @property
    def blocking(self) -> list[Problem]:
        return [p for p in self.problems if p.blocking]

    @property
    def record_only_possible(self) -> bool:
        """The record can be updated without moving files: only files are missing."""
        blocking = self.blocking
        return (
            bool(blocking)
            and all(p.code == "source_missing" for p in blocking)
            and bool(self.changes)
        )

    def can_apply(self, record_only: bool = False) -> bool:
        if record_only:
            return self.record_only_possible or (not self.blocking and bool(self.changes))
        return not self.blocking

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "kind": self.kind,
            "summary": self.summary,
            "moves": [asdict(m) for m in self.moves],
            "changes": [asdict(c) for c in self.changes],
            "problems": [asdict(p) for p in self.problems],
            "folders_to_tidy": list(self.folders_to_tidy),
            "record_only_possible": self.record_only_possible,
            "can_apply": self.can_apply(),
            "token": self.token,
        }


# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------


def _resolve(path: Path) -> Path:
    try:
        return path.resolve()
    except OSError:
        return path.absolute()


def inside_roots(path: Path, roots: list[Path]) -> bool:
    """True when ``path`` (symlinks followed) lies strictly inside one of ``roots``."""
    target = _resolve(path)
    for root in roots:
        base = _resolve(root)
        if target != base and target.is_relative_to(base):
            return True
    return False


def _same_file(a: Path, b: Path) -> bool:
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def _device(path: Path) -> int | None:
    """The device a path is on, or would be on (its nearest existing folder)."""
    probe = path
    while True:
        try:
            return os.stat(probe).st_dev
        except OSError:
            parent = probe.parent
            if parent == probe:
                return None
            probe = parent


def find_sidecars(media: Path) -> list[Path]:
    """Files beside ``media`` that belong to it (subtitles, .nfo, thumbnails)."""
    folder = media.parent
    stem = media.stem
    try:
        entries = list(folder.iterdir())
    except OSError:
        return []
    found = []
    for entry in entries:
        if entry == media or not entry.is_file():
            continue
        name = entry.name
        suffix = entry.suffix.lower()
        if suffix not in SIDECAR_EXTENSIONS or suffix in IMPORTABLE_VIDEO_EXTENSIONS:
            continue
        if not name.startswith(stem):
            continue
        middle = name[len(stem) : len(name) - len(entry.suffix)]
        if _SIDECAR_MIDDLE.match(middle):
            found.append(entry)
    return sorted(found)


def _sidecar_target(sidecar: Path, media_source: Path, media_target: Path) -> Path:
    rest = sidecar.name[len(media_source.stem) :]
    return media_target.parent / f"{media_target.stem}{rest}"


# ---------------------------------------------------------------------------
# Planning
# ---------------------------------------------------------------------------


def _token(plan: Plan, request: dict) -> str:
    body = {
        "request": request,
        "job_id": plan.job_id,
        "kind": plan.kind,
        "moves": [asdict(m) for m in plan.moves],
        "changes": [asdict(c) for c in plan.changes],
        "problems": [(p.code, p.title_id, p.path) for p in plan.problems],
    }
    raw = json.dumps(body, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def _track_label(track: TrackInfo) -> str:
    return f"Track {track.title_index + 1}"


def _assignment_label(content_type: str, episode: str | None, is_extra: bool, edition) -> str:
    if is_extra:
        return "Extra"
    if content_type == "tv":
        return episode or "Nothing"
    return f"Movie ({edition})" if edition else "Movie"


def _check_moves(planned: list[tuple[TrackInfo, Path, Path]], roots: Roots, plan: Plan) -> None:
    """Turn (track, source, target) media moves into checked moves and problems."""
    root_list = roots.all()
    targets_seen: dict[str, int | None] = {}
    sources = {str(_resolve(source)) for _, source, _ in planned}
    tidy: set[str] = set()

    def claim(target: Path, title_id: int | None) -> bool:
        key = str(_resolve(target)).casefold() if os.name == "nt" else str(_resolve(target))
        if key in targets_seen:
            plan.problems.append(
                Problem(
                    "duplicate_target",
                    f"Two files would be moved to {target}.",
                    title_id=title_id,
                    path=str(target),
                )
            )
            return False
        targets_seen[key] = title_id
        return True

    for track, source, target in planned:
        tid = track.title_id
        if not inside_roots(source, root_list):
            plan.problems.append(
                Problem(
                    "outside_library",
                    f"{_track_label(track)} is filed at {source}, which is outside the "
                    "configured library folders, so Engram won't move it.",
                    title_id=tid,
                    path=str(source),
                )
            )
            continue
        if not inside_roots(target, root_list):
            plan.problems.append(
                Problem(
                    "outside_library",
                    f"{_track_label(track)} would go to {target}, outside the library.",
                    title_id=tid,
                    path=str(target),
                )
            )
            continue
        if _resolve(source) == _resolve(target):
            continue  # already where it belongs
        if not source.exists():
            plan.problems.append(
                Problem(
                    "source_missing",
                    f"{_track_label(track)}'s file is not at {source} any more (moved or "
                    "renamed by hand?). The record can still be updated without moving it.",
                    title_id=tid,
                    path=str(source),
                )
            )
            continue
        if not claim(target, tid):
            continue
        existing = _existing_media(target)
        if existing is not None and not _same_file(existing, source):
            plan.problems.append(
                Problem(
                    "target_exists",
                    f"{existing} already exists. Engram never overwrites a file; move or "
                    "rename that one first.",
                    title_id=tid,
                    path=str(existing),
                )
            )
            continue
        if str(_resolve(target)) in sources and not _same_file(target, source):
            plan.problems.append(
                Problem(
                    "target_exists",
                    f"{target} is another track's file, which this edit also moves. "
                    "Edit one track at a time.",
                    title_id=tid,
                    path=str(target),
                )
            )
            continue
        plan.moves.append(Move(tid, "media", str(source), str(target)))
        if source.parent != target.parent:
            tidy.add(str(source.parent))
        src_dev, dst_dev = _device(source), _device(target.parent)
        if src_dev is not None and dst_dev is not None and src_dev != dst_dev:
            plan.problems.append(
                Problem(
                    "cross_device",
                    f"{_track_label(track)} moves to another drive, so it is copied and "
                    "then removed from the old place. That takes longer.",
                    blocking=False,
                    title_id=tid,
                    path=str(target),
                )
            )
        for sidecar in find_sidecars(source):
            side_target = _sidecar_target(sidecar, source, target)
            if not claim(side_target, tid):
                continue
            if side_target.exists() and not _same_file(side_target, sidecar):
                plan.problems.append(
                    Problem(
                        "target_exists",
                        f"{side_target} already exists (a file that goes with "
                        f"{_track_label(track)}). Engram never overwrites a file.",
                        title_id=tid,
                        path=str(side_target),
                    )
                )
                continue
            plan.moves.append(Move(tid, "sidecar", str(sidecar), str(side_target)))

    plan.folders_to_tidy = sorted(tidy)


def _finish(plan: Plan, request: dict) -> Plan:
    if not plan.moves and not plan.changes and not plan.blocking:
        plan.problems.append(
            Problem("nothing_to_change", "Nothing would change: the record already says this.")
        )
    plan.token = _token(plan, request)
    return plan


def _source_path(track: TrackInfo) -> Path | None:
    return Path(track.organized_to) if track.organized_to else None


def _movie_naming(job: JobInfo) -> tuple[str, bool]:
    """The name a movie is filed under and whether it is already clean (TMDB's)."""
    return job.title, bool(job.tmdb_name) and job.title == job.tmdb_name


def _movie_edition(job: JobInfo, edition: str | None) -> str | None:
    # Mirrors finalization: an edition the title already spells out is dropped.
    if edition and edition.lower() in job.title.lower():
        return None
    return edition


def _tmdb_str(tmdb_id: int | None) -> str | None:
    return str(tmdb_id) if tmdb_id else None


def plan_identity_change(
    job: JobInfo, change: IdentityChange, roots: Roots, request: dict | None = None
) -> Plan:
    """Plan renaming every filed track to the paths of a new identity."""
    request = request if request is not None else asdict(change)
    new_title = (change.title or "").strip()
    old_label = _identity_label(job.title, job.year, job.season, job.content_type)
    new_label = _identity_label(new_title, change.year, change.season, change.content_type)
    plan = Plan(job.job_id, "identity", f"{old_label} → {new_label}")

    if not new_title:
        plan.problems.append(Problem("invalid_request", "Choose a title."))
        return _finish(plan, request)
    if change.content_type != job.content_type:
        plan.problems.append(
            Problem(
                "invalid_request",
                "Changing a movie into a TV show (or back) isn't supported here: the tracks "
                "would each need a new assignment. Fix those files by hand.",
            )
        )
        return _finish(plan, request)
    if change.content_type == "tv" and change.season is None:
        plan.problems.append(Problem("invalid_request", "Choose the season."))
        return _finish(plan, request)
    root = roots.tv if job.content_type == "tv" else roots.movies
    if root is None:
        plan.problems.append(
            Problem("not_configured", "The library folder for this kind of disc isn't set.")
        )
        return _finish(plan, request)

    new_job = JobInfo(
        job_id=job.job_id,
        content_type=job.content_type,
        title=new_title,
        tmdb_name=new_title if change.tmdb_id else None,
        tmdb_id=change.tmdb_id,
        year=change.year,
        season=change.season,
        disc_number=job.disc_number,
        episode_namespace=job.episode_namespace,
        tracks=job.tracks,
    )
    for name, before, after in (
        ("detected_title", job.title, new_title),
        ("tmdb_name", job.tmdb_name, new_job.tmdb_name),
        ("tmdb_id", job.tmdb_id, change.tmdb_id),
        ("tmdb_year", job.year, change.year),
        ("detected_season", job.season, change.season if job.content_type == "tv" else None),
    ):
        if before != after:
            plan.changes.append(RecordChange(None, name, before, after))

    planned: list[tuple[TrackInfo, Path, Path]] = []
    taken: set[Path] = set()
    for track in job.tracks:
        source = _source_path(track)
        if not track.filed or source is None:
            continue
        suffix = library_suffix(source)
        if job.content_type == "tv":
            if track.is_extra:
                target = tv_extra_destination(
                    new_title,
                    change.season if change.season is not None else 1,
                    suffix,
                    root,
                    disc_number=job.disc_number or 1,
                    title_index=track.title_index,
                    year=change.year,
                    tmdb_id=_tmdb_str(change.tmdb_id),
                    cfg=roots.cfg,
                )
            else:
                parsed = parse_episode_code(track.matched_episode)
                if not parsed:
                    plan.problems.append(
                        Problem(
                            "invalid_request",
                            f"{_track_label(track)} has no episode code to rename by.",
                            title_id=track.title_id,
                        )
                    )
                    continue
                old_season, episodes = parsed
                new_season = change.season if change.season is not None else old_season
                code = format_episode_code(new_season, episodes)
                if code != track.matched_episode:
                    plan.changes.append(
                        RecordChange(track.title_id, "matched_episode", track.matched_episode, code)
                    )
                target = tv_episode_destination(
                    new_title,
                    code,
                    suffix,
                    root,
                    year=change.year,
                    tmdb_id=_tmdb_str(change.tmdb_id),
                    ordering=track.episode_ordering or "aired",
                    episode_namespace=job.episode_namespace,
                    cfg=roots.cfg,
                )
        else:
            name, clean = _movie_naming(new_job)
            if track.is_extra:
                extras = movie_extras_dir(
                    root,
                    name,
                    change.year,
                    tmdb_id=change.tmdb_id,
                    already_clean=clean,
                    cfg=roots.cfg,
                )
                if source.parent == extras:
                    target = source  # the folder keeps its name; so does the extra
                else:
                    target = next_free_movie_extra(extras, suffix, taken=taken)
            else:
                target = movie_destination(
                    root,
                    name,
                    change.year,
                    suffix,
                    tmdb_id=change.tmdb_id,
                    edition=_movie_edition(new_job, track.edition),
                    already_clean=clean,
                    cfg=roots.cfg,
                )
        taken.add(target)
        if str(target) != str(source):
            plan.changes.append(
                RecordChange(track.title_id, "organized_to", str(source), str(target))
            )
        planned.append((track, source, target))

    _check_moves(planned, roots, plan)
    return _finish(plan, request)


def _identity_label(title: str, year, season, content_type: str) -> str:
    label = title or "Unnamed disc"
    if content_type == "tv" and season is not None:
        return f"{label} · Season {season}"
    return f"{label} ({year})" if year else label


def plan_track_change(
    job: JobInfo, change: TrackChange, roots: Roots, request: dict | None = None
) -> Plan:
    """Plan moving one track to a new assignment (episode, the movie, or an extra)."""
    request = request if request is not None else asdict(change)
    track = next((t for t in job.tracks if t.title_id == change.title_id), None)
    if track is None:
        raise LookupError(f"Track {change.title_id} is not on this disc")
    plan = Plan(job.job_id, "track", "")

    before_label = _assignment_label(
        job.content_type, track.matched_episode, track.is_extra, track.edition
    )
    source = _source_path(track)
    if not track.filed or source is None:
        plan.summary = f"{_track_label(track)}: {before_label}"
        plan.problems.append(
            Problem(
                "not_filed",
                f"{_track_label(track)} was not filed into the library, so there is no file "
                "to move.",
                title_id=track.title_id,
            )
        )
        return _finish(plan, request)

    root = roots.tv if job.content_type == "tv" else roots.movies
    if root is None:
        plan.problems.append(
            Problem("not_configured", "The library folder for this kind of disc isn't set.")
        )
        return _finish(plan, request)

    suffix = library_suffix(source)
    new_episode: str | None = track.matched_episode
    new_extra = track.is_extra
    new_edition = track.edition
    target: Path | None = None

    if job.content_type == "tv":
        if change.kind == "episode":
            parsed = parse_episode_code(change.episode_code)
            if not parsed:
                plan.summary = f"{_track_label(track)}: {before_label}"
                plan.problems.append(Problem("invalid_request", "Choose an episode, like S01E03."))
                return _finish(plan, request)
            new_episode = format_episode_code(*parsed)
            new_extra = False
            target = tv_episode_destination(
                job.title,
                new_episode,
                suffix,
                root,
                year=job.year,
                tmdb_id=_tmdb_str(job.tmdb_id),
                ordering=track.episode_ordering or "aired",
                episode_namespace=job.episode_namespace,
                cfg=roots.cfg,
            )
        elif change.kind == "extra":
            season = job.season
            if season is None:
                parsed = parse_episode_code(track.matched_episode)
                season = parsed[0] if parsed else 1
            new_episode = None
            new_extra = True
            target = tv_extra_destination(
                job.title,
                season,
                suffix,
                root,
                disc_number=job.disc_number or 1,
                title_index=track.title_index,
                year=job.year,
                tmdb_id=_tmdb_str(job.tmdb_id),
                cfg=roots.cfg,
            )
        else:
            plan.problems.append(
                Problem("invalid_request", "A TV disc's track is an episode or an extra.")
            )
    else:
        name, clean = _movie_naming(job)
        if change.kind == "movie":
            new_extra = False
            new_edition = (change.edition or "").strip() or None
            target = movie_destination(
                root,
                name,
                job.year,
                suffix,
                tmdb_id=job.tmdb_id,
                edition=_movie_edition(job, new_edition),
                already_clean=clean,
                cfg=roots.cfg,
            )
        elif change.kind == "extra":
            new_extra = True
            extras = movie_extras_dir(
                root, name, job.year, tmdb_id=job.tmdb_id, already_clean=clean, cfg=roots.cfg
            )
            if track.is_extra and source.parent == extras:
                target = source  # already an extra in this movie's Extras/
            else:
                target = next_free_movie_extra(extras, suffix)
        else:
            plan.problems.append(
                Problem("invalid_request", "A movie's track is the movie or an extra.")
            )

    after_label = _assignment_label(job.content_type, new_episode, new_extra, new_edition)
    plan.summary = f"{_track_label(track)}: {before_label} → {after_label}"
    if target is None:
        return _finish(plan, request)

    tid = track.title_id
    for name_, before, after in (
        ("matched_episode", track.matched_episode, new_episode),
        ("is_extra", track.is_extra, new_extra),
        ("edition", track.edition, new_edition),
        ("organized_to", str(source), str(target)),
    ):
        if before != after:
            plan.changes.append(RecordChange(tid, name_, before, after))

    _check_moves([(track, source, target)], roots, plan)
    return _finish(plan, request)


# ---------------------------------------------------------------------------
# Applying
# ---------------------------------------------------------------------------


class MoveFailed(Exception):
    """A move failed part-way. ``rolled_back`` says whether the library is as before."""

    def __init__(self, message: str, *, rolled_back: bool, stuck: list[dict], done: list[Move]):
        super().__init__(message)
        self.rolled_back = rolled_back
        self.stuck = stuck
        self.done = done


def move_without_overwrite(src: Path, dst: Path) -> None:
    """Move ``src`` to ``dst``; raise FileExistsError rather than replace anything.

    POSIX ``rename`` silently replaces an existing target, so the move is a hard
    link (which refuses an existing name) followed by removing the old name. On
    Windows ``rename`` itself refuses an existing target. Between drives the file
    is copied and the source removed only once the copy is whole
    (``move_media_file``).
    """
    if os.path.lexists(dst) and not _same_file(src, dst):
        raise FileExistsError(errno.EEXIST, "Target already exists", str(dst))
    cross_device = False
    if os.name == "nt":
        try:
            os.rename(src, dst)
            return
        except OSError as e:
            if e.errno != errno.EXDEV and getattr(e, "winerror", None) != 17:
                raise
            cross_device = True
    else:
        if _same_file(src, dst):
            os.rename(src, dst)  # a case-only rename of one file
            return
        try:
            os.link(src, dst)
        except FileExistsError:
            raise
        except OSError as e:
            if e.errno == errno.EXDEV:
                cross_device = True
            else:
                # The filesystem has no hard links (FAT, some network shares).
                if os.path.lexists(dst):
                    raise FileExistsError(errno.EEXIST, "Target already exists", str(dst)) from e
                os.rename(src, dst)
                return
        else:
            try:
                os.unlink(src)
            except OSError:
                os.unlink(dst)
                raise
            return
    if cross_device:
        if os.path.lexists(dst):
            raise FileExistsError(errno.EEXIST, "Target already exists", str(dst))
        move_media_file(src, dst)


def _make_dirs(folder: Path) -> list[Path]:
    """Create ``folder`` and missing parents; return the ones created, outermost first."""
    missing: list[Path] = []
    probe = folder
    while not probe.exists():
        missing.append(probe)
        if probe.parent == probe:
            break
        probe = probe.parent
    missing.reverse()
    for d in missing:
        d.mkdir(exist_ok=True)
    return missing


def undo_moves(done: list[Move], created: list[Path]) -> list[dict]:
    """Move ``done`` back, newest first, and drop folders the edit created.

    Returns the moves that could not be undone (``[]`` when the library is as before).
    """
    stuck: list[dict] = []
    for move in reversed(done):
        try:
            move_without_overwrite(Path(move.target), Path(move.source))
        except OSError as e:
            stuck.append({"from": move.source, "to": move.target, "error": str(e)})
    for folder in reversed(created):
        try:
            folder.rmdir()  # only ever removes an empty folder
        except OSError:
            pass
    return stuck


def apply_moves(moves: list[Move], roots: list[Path]) -> tuple[list[Move], list[Path]]:
    """Carry out ``moves`` in order, all or nothing.

    Every move is checked again first (source there, target free, both inside
    the library). On a failure part-way the moves already made are undone and
    ``MoveFailed`` says whether that worked. Returns the moves made and the
    folders created, so the caller can undo them if recording the edit fails.
    """
    for move in moves:
        src, dst = Path(move.source), Path(move.target)
        if not inside_roots(src, roots) or not inside_roots(dst, roots):
            raise MoveFailed(
                f"{src} or {dst} is outside the library.", rolled_back=True, stuck=[], done=[]
            )
        if not src.exists():
            raise MoveFailed(f"{src} is not there any more.", rolled_back=True, stuck=[], done=[])
        if os.path.lexists(dst) and not _same_file(src, dst):
            raise MoveFailed(f"{dst} already exists.", rolled_back=True, stuck=[], done=[])

    done: list[Move] = []
    created: list[Path] = []
    for move in moves:
        try:
            created.extend(_make_dirs(Path(move.target).parent))
            move_without_overwrite(Path(move.source), Path(move.target))
        except OSError as e:
            stuck = undo_moves(done, created)
            raise MoveFailed(
                f"Moving {move.source} to {move.target} failed: {e}",
                rolled_back=not stuck,
                stuck=stuck,
                done=done,
            ) from e
        done.append(move)
    return done, created


def tidy_folders(folders: list[str], roots: list[Path]) -> list[str]:
    """Remove each folder, and its parents up to the library root, while empty.

    ``rmdir`` only removes an empty folder, so a folder holding anything at all
    (a hidden file included) is kept. Returns the folders removed.
    """
    removed: list[str] = []
    resolved_roots = [_resolve(r) for r in roots]
    for name in sorted(set(folders), key=len, reverse=True):
        folder = Path(name)
        while inside_roots(folder, roots) and _resolve(folder) not in resolved_roots:
            try:
                folder.rmdir()
            except OSError:
                break
            removed.append(str(folder))
            folder = folder.parent
    return removed
