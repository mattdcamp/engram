"""The review plan: what a job's review page should show and why (Engram v2).

One place that sorts a job's tracks into groups (feature, alternates, extras,
not ripped, failed, done), says for every track why it landed there and what
the reviewer is expected to do with it, and states the job-level blockers and
the one primary action. The browser stops re-deriving these rules, and every
client (review page, phone, Discord) says the same thing.

Pure: it reads a job, its titles and a few settings and touches nothing. The
reasons come from what the pipeline already records on each title
(``match_details`` markers, ``is_extra``, state) plus the disc's alternate
versions; nothing here decides anything the pipeline didn't.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Literal

from app.core.analyst import version_verdicts
from app.core.episode_codes import format_episode_code, parse_episode_code
from app.core.review_sources import Source, identity_sources, track_sources

GroupKey = Literal["features", "alternates", "episodes", "extras", "not_ripped", "failed", "done"]

ReasonCode = Literal[
    # Not ripped
    "stopped",
    "duplicate",
    "alternate_version",
    "too_short",
    "user_skipped",
    "play_all",
    # Settled: its content is already in the library (rip_only_missing)
    "already_in_library",
    # Extras
    "extra_runtime",
    "not_feature",
    "extra",
    # Movie feature
    "likely_original",
    "probable_original",
    "longest",
    "selected",
    "feature_candidate",
    # TV episodes
    "matched",
    "low_confidence",
    "unmatched",
    "episode_conflict",
    "organize_failed",
    # Extras held for keep or discard (movie, extras policy "ask")
    "held_extra",
    # Any
    "library_conflict",
    "rip_failed",
    "waiting_to_rip",
    "in_progress",
    "failed",
    "discarded",
    "unselected",
    "filed",
]

# What the reviewer is expected to do with the track:
#   feature  file it as the movie        keep    accept its match as it stands
#   assign   give it an episode          extra   file (or keep) it as an extra
#   discard  drop it                     wait    the pipeline is still on it
#   resolve  its library slot is taken: replace, keep both, or file it elsewhere
#   rerip    its rip failed: re-rip it (disc in the drive) or leave it out
#   none     nothing to do (no file, or already settled)
SuggestedAction = Literal[
    "feature", "keep", "assign", "extra", "discard", "wait", "resolve", "rerip", "none"
]

# runtime_mismatch, rip_failed and season_unknown inform without stopping the
# primary action on their own; the others block it.
BlockerCode = Literal[
    "identity_unresolved",
    "runtime_mismatch",
    "episode_conflict",
    "library_conflict",
    "rip_failed",
    "season_unknown",
    "in_progress",
    "needs_choice",
]

PrimaryCode = Literal[
    "none",
    "start_rip",
    "identify",
    "file_movie",
    "resolve_conflict",
    "file_as_extras",
    "choose",
    "choose_season",
    "fix_conflicts",
    "file_episodes",
]

# Kept in step with the pipeline's own constants (job_manager / disc_job); the
# literals avoid importing the services layer into a pure module.
PLAY_ALL_REASON = "Play All concatenation title"
RIP_HOLD_REASON_PREFIX = "Holding before the rip"
DISCARDED = "skip"
# finalization_coordinator.UNSELECTED_BY_USER_REASON: a movie cut whose rip was
# deleted when another cut was filed.
UNSELECTED_BY_USER_REASON = "Unselected by user"
# matching_coordinator.RIP_FAILURE_ERROR_CODES: the rip itself failed, so the
# title (in REVIEW) has nothing to file until it is re-ripped.
RIP_FAILURE_CODES = frozenset({"incomplete_rip", "rip_stalled", "rip_ejected", "rerip_stopped"})
# match_details["error"] for a title whose library slot is already taken, and
# for one whose move into the library failed (finalization_coordinator).
FILE_EXISTS = "file_exists"
ORGANIZE_FAILED = "organize_failed"
# Backend-written explanations safe to show on a track (the review page's
# REVIEW_NOTICE_CODES); matching_task_failed is left out as it is raw exception text.
REVIEW_NOTICE_CODES = frozenset(
    {
        "references_unreadable",
        "multi_episode_detected",
        "numbering_divergent",
        "audio_language_unsupported",
        "discdb_disagreement",
    }
)
# library_presence.IN_LIBRARY_KEY: the evidence a track skipped before the rip
# because the library already holds it carries (the rip_only_missing setting).
IN_LIBRARY_KEY = "already_in_library"
# Hand-imported files are the user's originals: Select never deletes them.
IMPORT_DRIVE_ID = "import"

_EPISODE_CODE = re.compile(r"^S\d{1,3}E\d{1,4}", re.IGNORECASE)
_IN_PROGRESS_STATES = {"ripping", "queued", "matching"}
# Below this a TV match is a guess the reviewer should confirm.
LOW_CONFIDENCE = 0.75


@dataclass
class Reason:
    code: ReasonCode
    text: str
    evidence: dict[str, Any] = field(default_factory=dict)


@dataclass
class TrackPlan:
    title_id: int
    title_index: int
    duration_seconds: int
    state: str
    group: GroupKey
    suggested_action: SuggestedAction
    reason: Reason
    matched_episode: str | None = None
    match_confidence: float = 0.0
    video_resolution: str | None = None
    is_extra: bool = False
    # Who had a say on the track's episode, with each one's own confidence.
    sources: list[Source] = field(default_factory=list)


@dataclass
class GroupPlan:
    key: GroupKey
    label: str
    title_ids: list[int]
    collapsed: bool
    summary: str


@dataclass
class Blocker:
    code: BlockerCode
    text: str
    count: int = 0


@dataclass
class PrimaryAction:
    code: PrimaryCode
    label: str
    enabled: bool
    # The movie feature the action files, when there is one.
    title_id: int | None = None
    # A blocker the reviewer may override with a second tap (a runtime warning).
    requires_confirmation: bool = False
    # file_movie: held extras filing the feature keeps (into Extras/), and other
    # rips it deletes from staging. file_as_extras: tracks it files as extras.
    keeps_extras: int = 0
    deletes_rips: int = 0


@dataclass
class ReviewPlan:
    job_id: int
    content_type: str
    job_state: str
    review_reason: str | None
    extras_policy: str
    groups: list[GroupPlan]
    tracks: list[TrackPlan]
    blockers: list[Blocker]
    primary_action: PrimaryAction
    # Who had a say on what the disc is (name, kind, season).
    identity_sources: list[Source] = field(default_factory=list)


def _value(value: Any) -> Any:
    """An enum's value, or the value itself (models and plain test objects)."""
    return getattr(value, "value", value)


def _details(title: Any) -> dict:
    raw = getattr(title, "match_details", None)
    if not raw:
        return {}
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _clock(seconds: int) -> str:
    """1:57:36, 14:10, 0:30."""
    seconds = max(0, int(seconds or 0))
    hours, rest = divmod(seconds, 3600)
    minutes, secs = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def _minutes(seconds: int) -> int:
    return round((seconds or 0) / 60)


def _is_real_episode(code: str | None) -> bool:
    return bool(code and _EPISODE_CODE.match(code))


def _count_candidates(candidates_json: str | None) -> int:
    if not candidates_json:
        return 0
    try:
        parsed = json.loads(candidates_json)
    except (TypeError, ValueError):
        return 0
    return len(parsed) if isinstance(parsed, list) else 0


def identity_unresolved(job: Any, titles: list[Any], *, tmdb_configured: bool = True) -> bool:
    """The review is to confirm which show or film this is, not to file tracks.

    Mirrors the review page's ``isIdentityUnresolved``: no TMDB id, or a
    same-name collision while nothing has been processed yet. Without a TMDB key
    a typed name is accepted, since an id can never be resolved.
    """
    if _value(job.state) != "review_needed":
        return False
    if not tmdb_configured and (getattr(job, "detected_title", None) or "").strip():
        return False
    processed = any(_value(t.state) in ("matched", "review", "completed") for t in titles)
    return getattr(job, "tmdb_id", None) is None or (
        _count_candidates(getattr(job, "candidates_json", None)) >= 2 and not processed
    )


def _rip_held(job: Any, titles: list[Any]) -> bool:
    """Scanned and waiting for Start rip (the hold-before-rip setting)."""
    if _value(job.state) != "review_needed":
        return False
    if not (getattr(job, "review_reason", None) or "").startswith(RIP_HOLD_REASON_PREFIX):
        return False
    if getattr(job, "backup_status", None) == "completed" or not titles:
        return False
    return all(
        _value(t.state) in ("pending", "skipped")
        or (_value(t.state) == "completed" and _details(t).get("reason") == PLAY_ALL_REASON)
        for t in titles
    )


def _alternates(titles: list[Any]) -> tuple[dict[int, int], dict[int, int]]:
    """Localized versions of the film as (verdict, guess): see ``version_verdicts``."""
    return version_verdicts(
        [
            SimpleNamespace(
                index=t.title_index,
                duration_seconds=t.duration_seconds,
                source_filename=getattr(t, "source_filename", None),
                segment_map=getattr(t, "segment_map", None),
            )
            for t in titles
        ]
    )


def _settled_reason(title: Any, details: dict, is_movie: bool) -> tuple[GroupKey, Reason] | None:
    """Group and reason for a track with nothing left to decide, else None."""
    state = _value(title.state)

    if state == "skipped":
        if details.get("stopped"):
            return "not_ripped", Reason("stopped", "Stopped while it was ripping")
        if details.get("auto_skipped"):
            found = details.get(IN_LIBRARY_KEY)
            if isinstance(found, dict):
                # Not an extra and not missing: its episode is in the library.
                return "done", Reason(
                    "already_in_library",
                    details.get("reason") or "Already in the library",
                    {
                        "episode": found.get("episode"),
                        "library_path": found.get("library_path"),
                        "job_id": found.get("job_id"),
                        "evidence": found.get("evidence"),
                    },
                )
            if isinstance(details.get("duplicate_of"), int):
                of = details["duplicate_of"]
                return "not_ripped", Reason(
                    "duplicate", details.get("reason") or f"Same video as #{of}", {"of_index": of}
                )
            if isinstance(details.get("alternate_of"), int):
                of = details["alternate_of"]
                return "not_ripped", Reason(
                    "alternate_version",
                    details.get("reason") or f"Alternate version of #{of}",
                    {"of_index": of},
                )
            return "extras", Reason(
                "too_short",
                details.get("reason") or "Too short to be an episode",
                {"minutes": _minutes(title.duration_seconds), "policy": "skip"},
            )
        return "not_ripped", Reason("user_skipped", "Skipped before the rip")

    if state == "completed":
        if details.get("reason") == PLAY_ALL_REASON:
            return "not_ripped", Reason(
                "play_all", "Play All: the episodes joined into one track, not ripped"
            )
        if details.get("auto_sorted") == "extras" and details.get("action") == "skipped":
            code: ReasonCode = "not_feature" if is_movie else "extra_runtime"
            return "extras", Reason(
                code,
                details.get("reason") or "Extra",
                {"minutes": _minutes(title.duration_seconds), "policy": "skip"},
            )
        episode = title.matched_episode
        if getattr(title, "is_extra", False) or episode == "extra":
            text = "Added as an extra"
        elif _is_real_episode(episode):
            text = f"Added as {episode.upper()}"
        else:
            text = "In library"
        return "done", Reason(
            "filed", text, {"organized_to": getattr(title, "organized_to", None) or None}
        )

    if state == "failed":
        if title.matched_episode == DISCARDED:
            return "done", Reason("discarded", "Discarded")
        if details.get("reason") == UNSELECTED_BY_USER_REASON:
            # Ripped, then deleted on purpose when another cut was filed: settled,
            # not a failure (and it was ripped, so not "not ripped" either).
            return "done", Reason("unselected", "Rip deleted when another cut was added")
        message = (
            details.get("message")
            or details.get("reason")
            or getattr(title, "error_message", None)
            or "Failed"
        )
        evidence = {"error": details["error"]} if details.get("error") else {}
        return "failed", Reason("failed", str(message), evidence)

    return None


_EXISTING_PATH = re.compile(r"already exists:\s*(.+?)(?:\s+—\s|$)")


def _existing_path(title: Any, details: dict) -> str | None:
    """The library file a FILE_EXISTS conflict collides with, when recorded.

    The coordinator stores only the organizer's message ("File already exists:
    <path>" with, for TV, a hint after an em dash), so the path is read back
    out of it when no structured field carries it.
    """
    known = getattr(title, "existing_file_path", None) or details.get("existing_path")
    if known:
        return str(known)
    match = _EXISTING_PATH.search(str(details.get("message") or ""))
    return match.group(1).strip() if match else None


def _library_conflict_reason(title: Any, details: dict) -> Reason:
    existing = _existing_path(title, details)
    text = (
        f"Already in the library as {existing}"
        if existing
        else "Already in the library: a file with this name exists"
    )
    return Reason(
        "library_conflict",
        text,
        {
            "existing_path": existing,
            "conflict_resolution": getattr(title, "conflict_resolution", None),
            "message": details.get("message"),
        },
    )


def _rip_failed_reason(job: Any, title: Any, details: dict) -> Reason:
    attempts = details.get("rerip_attempts")
    if not isinstance(attempts, int):
        attempts = getattr(title, "rerip_attempts", 0) or 0
    message = details.get("message")
    # The manual Re-rip (POST .../rerip) takes any REVIEW title of a job in
    # review, past the automatic cap; it needs the disc, so never an import.
    possible = (
        _value(job.state) == "review_needed" and getattr(job, "drive_id", None) != IMPORT_DRIVE_ID
    )
    return Reason(
        "rip_failed",
        f"The rip failed: {message}" if message else "The rip failed",
        {
            "error": details.get("error"),
            "rerip_attempts": attempts,
            "rerip_possible": possible,
            "auto_rerip": bool(details.get("rerip_eligible")),
        },
    )


def _is_extra_like(title: Any, details: dict) -> bool:
    return bool(
        getattr(title, "is_extra", False)
        or title.matched_episode == "extra"
        or details.get("auto_sorted") == "extras"
    )


def _plan_tracks(
    job: Any, titles: list[Any], *, held: bool
) -> tuple[list[TrackPlan], dict[int, int]]:
    """Every track's group, reason and suggested action."""
    is_movie = _value(job.content_type) == "movie"
    main: GroupKey = "features" if is_movie else "episodes"
    alternates, guessed = _alternates(titles) if is_movie else ({}, {})
    originals = set(alternates.values())
    plans: list[TrackPlan] = []
    season = getattr(job, "detected_season", None)

    def plan(title, group, action, reason) -> TrackPlan:
        return TrackPlan(
            title_id=title.id,
            title_index=title.title_index,
            duration_seconds=title.duration_seconds or 0,
            state=_value(title.state),
            group=group,
            suggested_action=action,
            reason=reason,
            matched_episode=title.matched_episode,
            match_confidence=title.match_confidence or 0.0,
            video_resolution=getattr(title, "video_resolution", None),
            is_extra=bool(getattr(title, "is_extra", False)),
            sources=track_sources(title, season),
        )

    open_features: list[Any] = []
    conflicted: dict[int, Reason] = {}
    for title in titles:
        details = _details(title)
        state = _value(title.state)
        settled = _settled_reason(title, details, is_movie)
        if settled is not None:
            plans.append(plan(title, settled[0], "none", settled[1]))
            continue
        if state == "pending":
            text = "Waiting for Start rip" if held else "Waiting to be ripped"
            plans.append(plan(title, main, "wait", Reason("waiting_to_rip", text)))
            continue
        if state in _IN_PROGRESS_STATES:
            label = {"ripping": "Ripping", "queued": "Waiting for a matching slot"}.get(
                state, "Matching"
            )
            plans.append(plan(title, main, "wait", Reason("in_progress", label)))
            continue
        # REVIEW or MATCHED: something for the reviewer to look at.
        error = details.get("error")
        if state == "review" and error in RIP_FAILURE_CODES:
            # Nothing was saved: never a feature, never an episode to pick.
            plans.append(plan(title, "failed", "rerip", _rip_failed_reason(job, title, details)))
            continue
        if error == FILE_EXISTS:
            reason = _library_conflict_reason(title, details)
            if is_movie and not _is_extra_like(title, details):
                # The cut already chosen for filing; it is the feature to resolve.
                open_features.append(title)
                conflicted[title.id] = reason
                continue
            group: GroupKey = "extras" if _is_extra_like(title, details) else main
            plans.append(plan(title, group, "resolve", reason))
            continue
        if is_movie and getattr(title, "is_extra", False) and state == "review":
            # Extras policy "ask": filed into Extras/ with the feature unless discarded.
            plans.append(
                plan(
                    title,
                    "extras",
                    "extra",
                    Reason(
                        "held_extra",
                        "Extra, kept unless you discard it",
                        {"minutes": _minutes(title.duration_seconds), "policy": "ask"},
                    ),
                )
            )
            continue
        if _is_extra_like(title, details):
            code: ReasonCode = (
                "not_feature"
                if is_movie and details.get("reason") == "Not the main feature"
                else "extra_runtime"
                if not is_movie and details.get("auto_sorted") == "extras"
                else "extra"
            )
            text = details.get("reason") or "Extra"
            plans.append(
                plan(
                    title,
                    "extras",
                    "extra",
                    Reason(code, text, {"minutes": _minutes(title.duration_seconds)}),
                )
            )
            continue
        if is_movie:
            if title.title_index in alternates:
                of = alternates[title.title_index]
                plans.append(
                    plan(
                        title,
                        "alternates",
                        "discard",
                        Reason(
                            "alternate_version",
                            f"Alternate version of #{of}, likely localized",
                            {"of_index": of},
                        ),
                    )
                )
                continue
            open_features.append(title)
            continue
        plans.append(plan(title, "episodes", "assign", Reason("unmatched", "No episode matched")))

    feature_id = (
        _plan_features(open_features, originals, set(guessed.values()), plans, plan, conflicted)
        if is_movie
        else None
    )
    if not is_movie:
        _plan_episodes(titles, plans)
    _surface_recorded_messages(titles, plans)
    order = {t.id: i for i, t in enumerate(titles)}
    plans.sort(key=lambda p: order[p.title_id])
    return plans, ({"feature_id": feature_id} if feature_id is not None else {})


def _plan_features(
    open_features, originals, probable_originals, plans, plan, conflicted
) -> int | None:
    """Pick the suggested feature among a movie's feature-length tracks.

    A cut parked on a library conflict was already chosen for filing (the
    conflict came from filing it), so it is the feature, to be resolved.
    ``probable_originals`` are a guess (the lowest-numbered of several language
    versions nothing tells apart): good enough to suggest, and the other
    versions stay in the same group as cuts the reviewer can pick instead.
    """
    if not open_features:
        return None
    in_conflict = [t for t in open_features if t.id in conflicted]
    if in_conflict:
        pick = max(in_conflict, key=lambda t: t.duration_seconds or 0)
        plans.append(plan(pick, "features", "resolve", conflicted[pick.id]))
        _plan_other_cuts(open_features, pick, plans, plan)
        return pick.id
    selected = [t for t in open_features if getattr(t, "is_selected", False)]
    originals_open = [t for t in open_features if t.title_index in originals]
    probable_open = [t for t in open_features if t.title_index in probable_originals]
    if len(open_features) > 1 and len(selected) == 1:
        pick, code, text = selected[0], "selected", "The pipeline's pick"
    elif originals_open:
        pick = max(originals_open, key=lambda t: t.duration_seconds or 0)
        code, text = "likely_original", "Likely the original version"
    elif probable_open:
        pick = max(probable_open, key=lambda t: t.duration_seconds or 0)
        code, text = "probable_original", "Probably the original version (lowest playlist)"
    else:
        pick = max(open_features, key=lambda t: t.duration_seconds or 0)
        code, text = "longest", "Longest feature-length track"
    if len(open_features) == 1:
        code, text = "longest", "The only feature-length track"
    plans.append(
        plan(
            pick,
            "features",
            "feature",
            Reason(code, text, {"minutes": _minutes(pick.duration_seconds)}),
        )
    )
    _plan_other_cuts(open_features, pick, plans, plan)
    return pick.id


def _plan_other_cuts(open_features, pick, plans, plan) -> None:
    for title in open_features:
        if title is pick:
            continue
        delta = _minutes(title.duration_seconds) - _minutes(pick.duration_seconds)
        sign = "+" if delta > 0 else "−" if delta < 0 else "±"
        plans.append(
            plan(
                title,
                "features",
                "discard",
                Reason(
                    "feature_candidate",
                    f"Another feature-length cut, {sign}{abs(delta)} min from #{pick.title_index}",
                    {"minutes": _minutes(title.duration_seconds), "delta_minutes": delta},
                ),
            )
        )


def _episode_parts(code: str | None) -> list[tuple[int, int]]:
    """``S01E01-E03`` → ``[(1, 1), (1, 2), (1, 3)]``; [] for a non-episode."""
    parsed = parse_episode_code(code)
    if not parsed:
        return []
    season, episodes = parsed
    return [(season, e) for e in episodes]


def _plan_episodes(titles: list[Any], plans: list[TrackPlan]) -> None:
    """Fill in TV tracks' match reasons, flagging an episode two tracks claim.

    A multi-episode track (``S01E01-E02``, ``S01E01E03``) claims each episode it
    covers, so it conflicts with any other track holding one of them. A track
    parked on a library conflict still claims its episode but keeps its reason.
    """
    by_id = {t.id: t for t in titles}
    claims: dict[tuple[int, int], list[int]] = defaultdict(list)
    for p in plans:
        if p.group == "episodes" and p.state in ("review", "matched"):
            for part in _episode_parts(by_id[p.title_id].matched_episode):
                claims[part].append(p.title_id)
    for p in plans:
        if p.group != "episodes" or p.state not in ("review", "matched"):
            continue
        if p.reason.code == "library_conflict":
            continue
        title = by_id[p.title_id]
        episode = (title.matched_episode or "").upper()
        parts = _episode_parts(episode)
        if not parts:
            continue
        shared = [part for part in parts if any(i != p.title_id for i in claims[part])]
        others = sorted(
            {by_id[i].title_index for part in shared for i in claims[part] if i != p.title_id}
        )
        confidence = round((title.match_confidence or 0.0) * 100)
        source = getattr(title, "match_source", None)
        evidence = {"episode": episode, "confidence": confidence, "source": source}
        if others:
            codes = [format_episode_code(season, [e]) for season, e in shared]
            subject = episode if len(parts) == 1 else ", ".join(codes)
            verb = "is" if len(codes) == 1 else "are"
            p.reason = Reason(
                "episode_conflict",
                f"{subject} {verb} also claimed by #{', #'.join(map(str, others))}",
                {**evidence, "also_indices": others, "shared_episodes": codes},
            )
            p.suggested_action = "assign"
        elif p.state == "matched" or (title.match_confidence or 0.0) >= LOW_CONFIDENCE:
            p.reason = Reason("matched", f"Matched {episode} ({confidence}%)", evidence)
            p.suggested_action = "keep"
        else:
            p.reason = Reason("low_confidence", f"Best guess {episode} at {confidence}%", evidence)
            p.suggested_action = "assign"


# Reasons a recorded failure message must not replace: each already says more.
_KEEP_REASON = frozenset({"episode_conflict", "library_conflict", "rip_failed"})


def _surface_recorded_messages(titles: list[Any], plans: list[TrackPlan]) -> None:
    """Put what the pipeline recorded about a track into its reason text.

    A failed move into the library (``organize_failed``) becomes its own reason:
    the track was already decided, so filing again retries it. A review notice
    (multi-episode, unreadable references, ...) keeps the track's code, so the
    blockers still count it, but says why instead of "No episode matched".
    """
    by_id = {t.id: t for t in titles}
    for p in plans:
        if p.state not in ("review", "matched") or p.reason.code in _KEEP_REASON:
            continue
        details = _details(by_id[p.title_id])
        error = details.get("error")
        message = details.get("message")
        if error == ORGANIZE_FAILED:
            p.reason = Reason(
                "organize_failed",
                f"Could not move this file into the library: {message or 'unknown error'}",
                {**p.reason.evidence, "message": message, "previous": p.reason.code},
            )
            if p.suggested_action == "assign":
                p.suggested_action = "keep"
        elif error in REVIEW_NOTICE_CODES and message:
            p.reason = Reason(p.reason.code, str(message), {**p.reason.evidence, "notice": error})


_LABELS = {
    "features": "Feature",
    "alternates": "Alternate versions",
    "episodes": "Episodes",
    "extras": "Extras",
    "not_ripped": "Not ripped",
    "failed": "Failed",
    "done": "Done",
}


def _group_summary(tracks: list[TrackPlan]) -> str:
    if not tracks:
        return "None"
    count = f"{len(tracks)} track{'s' if len(tracks) != 1 else ''}"
    lengths = sorted(t.duration_seconds for t in tracks)
    if len(tracks) == 1:
        return f"{count} · {_clock(lengths[0])}"
    return f"{count} · {_clock(lengths[0])} to {_clock(lengths[-1])}"


def build_review_plan(
    job: Any,
    titles: list[Any],
    *,
    extras_policy: str = "keep",
    tmdb_configured: bool = True,
) -> ReviewPlan:
    """The review plan for ``job`` from its ``titles`` (any order)."""
    titles = sorted(titles, key=lambda t: t.title_index)
    content_type = _value(job.content_type) or "unknown"
    is_movie = content_type == "movie"
    held = _rip_held(job, titles)
    tracks, extra = _plan_tracks(job, titles, held=held)

    keys: list[GroupKey] = (
        ["features", "alternates", "extras", "not_ripped", "failed", "done"]
        if is_movie
        else ["episodes", "extras", "not_ripped", "failed", "done"]
    )
    groups = []
    for key in keys:
        members = [t for t in tracks if t.group == key]
        label = "Tracks" if key == "episodes" and content_type != "tv" else _LABELS[key]
        collapsed = (
            key in ("not_ripped", "done")
            or (key == "extras" and extras_policy == "skip")
            or not members
        )
        groups.append(
            GroupPlan(
                key=key,
                label=label,
                title_ids=[t.title_id for t in members],
                collapsed=collapsed,
                summary=_group_summary(members),
            )
        )

    blockers: list[Blocker] = []
    unresolved = identity_unresolved(job, titles, tmdb_configured=tmdb_configured)
    if unresolved:
        blockers.append(
            Blocker("identity_unresolved", "Confirm which show or film this disc is first")
        )
    runtime_warning = getattr(job, "runtime_warning", None)
    if runtime_warning:
        blockers.append(Blocker("runtime_mismatch", runtime_warning))
    conflicts = sum(1 for t in tracks if t.reason.code == "episode_conflict")
    if conflicts:
        blockers.append(
            Blocker("episode_conflict", f"{conflicts} tracks claim the same episode", conflicts)
        )
    in_library = sum(1 for t in tracks if t.reason.code == "library_conflict")
    if in_library:
        blockers.append(
            Blocker(
                "library_conflict",
                f"{_plural(in_library, 'track')} already in the library",
                in_library,
            )
        )
    rip_failed = sum(1 for t in tracks if t.reason.code == "rip_failed")
    if rip_failed:
        blockers.append(
            Blocker(
                "rip_failed",
                f"{_plural(rip_failed, 'track')} failed to rip: re-rip or leave out",
                rip_failed,
            )
        )
    busy = sum(1 for t in tracks if t.reason.code == "in_progress")
    if busy:
        blockers.append(
            Blocker("in_progress", f"{busy} track{'s' if busy != 1 else ''} still working", busy)
        )
    choose = sum(
        1
        for t in tracks
        if t.suggested_action == "assign" and t.reason.code in ("unmatched", "low_confidence")
    )
    if choose:
        blockers.append(
            Blocker(
                "needs_choice",
                f"{choose} track{'s' if choose != 1 else ''} need{'s' if choose == 1 else ''} an episode",
                choose,
            )
        )
    if (
        content_type == "tv"
        and _value(job.state) == "review_needed"
        and not held
        and not unresolved
        and getattr(job, "detected_season", None) is None
    ):
        blockers.append(
            Blocker(
                "season_unknown",
                "The disc's season is unknown: choose it to list its episodes",
                choose,
            )
        )

    feature_id = extra.get("feature_id")
    keeps, deletes = _select_effects(job, titles, feature_id) if feature_id is not None else (0, 0)
    primary = _primary_action(
        job,
        tracks,
        blockers,
        held=held,
        unresolved=unresolved,
        feature_id=feature_id,
        keeps_extras=keeps,
        deletes_rips=deletes,
        extras_only=_extras_only_count(titles) if feature_id is None else 0,
    )
    return ReviewPlan(
        job_id=job.id,
        content_type=content_type,
        job_state=_value(job.state),
        review_reason=getattr(job, "review_reason", None),
        extras_policy=extras_policy,
        groups=groups,
        tracks=tracks,
        blockers=blockers,
        primary_action=primary,
        identity_sources=identity_sources(job),
    )


def _plural(count: int, noun: str) -> str:
    return f"{count} {noun}{'s' if count != 1 else ''}"


def _holds_rip(title: Any) -> bool:
    """Still has a rip in staging (ripped, not filed, not already removed)."""
    return (
        bool(getattr(title, "output_filename", None))
        and _value(title.state) not in ("failed", "skipped", "pending")
        and not getattr(title, "organized_to", None)
    )


def _is_held_extra(title: Any) -> bool:
    """``isHeldMovieExtra``: an extra waiting for keep or discard."""
    return bool(getattr(title, "is_extra", False)) and _value(title.state) == "review"


def _select_effects(job: Any, titles: list[Any], feature_id: int) -> tuple[int, int]:
    """(held extras kept, other rips deleted) when the feature is filed.

    Mirrors the Select cleanup in ``FinalizationCoordinator``: every other title
    holding a rip is deleted, except held extras, which go to Extras/ with the
    feature. An import's files are never deleted, and a cut answering a library
    conflict runs no cleanup and keeps no extras.
    """
    feature = next(t for t in titles if t.id == feature_id)
    if _details(feature).get("error") == FILE_EXISTS:
        return 0, 0
    others = [t for t in titles if t.id != feature_id and _holds_rip(t)]
    keeps = sum(1 for t in others if _is_held_extra(t))
    deletes = 0 if getattr(job, "drive_id", None) == IMPORT_DRIVE_ID else len(others) - keeps
    return keeps, deletes


def _extras_only_count(titles: list[Any]) -> int:
    """Tracks ``POST /review/file-as-extras`` would file (#813).

    Its filter, less the file-on-disk check a pure module cannot make: still in
    review, not discarded, holding a rip. A rip-failed track is left out here:
    its file, if any, is a truncated rip, not an extra worth filing.
    """
    return sum(
        1
        for t in titles
        if _value(t.state) not in ("failed", "skipped", "completed")
        and t.matched_episode != DISCARDED
        and getattr(t, "output_filename", None)
        and _details(t).get("error") not in RIP_FAILURE_CODES
    )


def _primary_action(
    job: Any,
    tracks: list[TrackPlan],
    blockers: list[Blocker],
    *,
    held: bool,
    unresolved: bool,
    feature_id: int | None,
    keeps_extras: int = 0,
    deletes_rips: int = 0,
    extras_only: int = 0,
) -> PrimaryAction:
    if _value(job.state) != "review_needed":
        return PrimaryAction("none", "Nothing to review", enabled=False)
    if held:
        to_rip = sum(1 for t in tracks if t.state == "pending")
        return PrimaryAction(
            "start_rip", f"Start rip ({to_rip} track{'s' if to_rip != 1 else ''})", enabled=True
        )
    if unresolved:
        return PrimaryAction("identify", "Confirm which disc this is", enabled=True)
    # These inform; the reviewer can still file what is ready around them.
    blocking = {b.code for b in blockers} - {"runtime_mismatch", "rip_failed", "season_unknown"}
    confirm = any(b.code == "runtime_mismatch" for b in blockers)
    if _value(job.content_type) == "movie":
        if feature_id is None:
            if extras_only:
                name = getattr(job, "detected_title", None) or "the movie"
                return PrimaryAction(
                    "file_as_extras",
                    f"Add {_plural(extras_only, 'track')} to the library as extras of {name}",
                    enabled="in_progress" not in blocking,
                    keeps_extras=extras_only,
                )
            return PrimaryAction("none", "No feature-length track to add", enabled=False)
        feature = next(t for t in tracks if t.title_id == feature_id)
        if feature.reason.code == "library_conflict":
            return PrimaryAction(
                "resolve_conflict",
                "Already in the library: replace it or keep both",
                enabled="in_progress" not in blocking,
                title_id=feature_id,
                requires_confirmation=confirm,
            )
        parts = [f"Add #{feature.title_index} to the library as the movie"]
        if keeps_extras:
            parts.append(f"keep {_plural(keeps_extras, 'extra')}")
        if deletes_rips:
            parts.append(f"delete {deletes_rips} other rip{'s' if deletes_rips != 1 else ''}")
        return PrimaryAction(
            "file_movie",
            ", ".join(parts),
            enabled="in_progress" not in blocking,
            title_id=feature_id,
            requires_confirmation=confirm,
            keeps_extras=keeps_extras,
            deletes_rips=deletes_rips,
        )
    needs = next((b for b in blockers if b.code == "needs_choice"), None)
    if needs:
        if any(b.code == "season_unknown" for b in blockers):
            return PrimaryAction("choose_season", "Choose the season first", enabled=False)
        return PrimaryAction("choose", f"Choose {needs.count} more", enabled=False)
    if "episode_conflict" in blocking:
        return PrimaryAction("fix_conflicts", "Fix the conflict", enabled=False)
    if "library_conflict" in blocking:
        first = next(t for t in tracks if t.reason.code == "library_conflict")
        return PrimaryAction(
            "resolve_conflict",
            "Already in the library: choose another episode, Extra or Discard",
            enabled=False,
            title_id=first.title_id,
        )
    episodes = sum(1 for t in tracks if t.suggested_action == "keep")
    extras = sum(1 for t in tracks if t.suggested_action == "extra")
    label = f"Add {episodes} episode{'s' if episodes != 1 else ''}"
    if extras:
        label += f" and {extras} extra{'s' if extras != 1 else ''}"
    label += " to the library"
    return PrimaryAction("file_episodes", label, enabled=bool(episodes or extras) and not blocking)
