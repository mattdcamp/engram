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

from app.core.analyst import find_alternate_versions

GroupKey = Literal["features", "alternates", "episodes", "extras", "not_ripped", "failed", "done"]

ReasonCode = Literal[
    # Not ripped
    "stopped",
    "duplicate",
    "alternate_version",
    "too_short",
    "user_skipped",
    "play_all",
    # Extras
    "extra_runtime",
    "not_feature",
    "extra",
    # Movie feature
    "likely_original",
    "longest",
    "selected",
    "feature_candidate",
    # TV episodes
    "matched",
    "low_confidence",
    "unmatched",
    "episode_conflict",
    # Any
    "waiting_to_rip",
    "in_progress",
    "failed",
    "discarded",
    "filed",
]

# What the reviewer is expected to do with the track:
#   feature  file it as the movie        keep    accept its match as it stands
#   assign   give it an episode          extra   file (or keep) it as an extra
#   discard  drop it                     wait    the pipeline is still on it
#   none     nothing to do (no file, or already settled)
SuggestedAction = Literal["feature", "keep", "assign", "extra", "discard", "wait", "none"]

BlockerCode = Literal[
    "identity_unresolved", "runtime_mismatch", "episode_conflict", "in_progress", "needs_choice"
]

PrimaryCode = Literal[
    "none", "start_rip", "identify", "file_movie", "choose", "fix_conflicts", "file_episodes"
]

# Kept in step with the pipeline's own constants (job_manager / disc_job); the
# literals avoid importing the services layer into a pure module.
PLAY_ALL_REASON = "Play All concatenation title"
RIP_HOLD_REASON_PREFIX = "Holding before the rip"
DISCARDED = "skip"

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


def _alternates(titles: list[Any]) -> dict[int, int]:
    return find_alternate_versions(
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
            text = "Filed as an extra"
        elif _is_real_episode(episode):
            text = f"Filed as {episode.upper()}"
        else:
            text = "Filed"
        return "done", Reason(
            "filed", text, {"organized_to": getattr(title, "organized_to", None) or None}
        )

    if state == "failed":
        if title.matched_episode == DISCARDED:
            return "done", Reason("discarded", "Discarded")
        message = (
            details.get("message")
            or details.get("reason")
            or getattr(title, "error_message", None)
            or "Failed"
        )
        return "failed", Reason("failed", str(message))

    return None


def _plan_tracks(
    job: Any, titles: list[Any], *, held: bool
) -> tuple[list[TrackPlan], dict[int, int]]:
    """Every track's group, reason and suggested action."""
    is_movie = _value(job.content_type) == "movie"
    main: GroupKey = "features" if is_movie else "episodes"
    alternates = _alternates(titles) if is_movie else {}
    originals = set(alternates.values())
    plans: list[TrackPlan] = []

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
        )

    open_features: list[Any] = []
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
        if (
            getattr(title, "is_extra", False)
            or title.matched_episode == "extra"
            or details.get("auto_sorted") == "extras"
        ):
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

    feature_id = _plan_features(open_features, originals, plans, plan) if is_movie else None
    if not is_movie:
        _plan_episodes(titles, plans)
    order = {t.id: i for i, t in enumerate(titles)}
    plans.sort(key=lambda p: order[p.title_id])
    return plans, ({"feature_id": feature_id} if feature_id is not None else {})


def _plan_features(open_features, originals, plans, plan) -> int | None:
    """Pick the suggested feature among a movie's feature-length tracks."""
    if not open_features:
        return None
    selected = [t for t in open_features if getattr(t, "is_selected", False)]
    originals_open = [t for t in open_features if t.title_index in originals]
    if len(open_features) > 1 and len(selected) == 1:
        pick, code, text = selected[0], "selected", "The pipeline's pick"
    elif originals_open:
        pick = max(originals_open, key=lambda t: t.duration_seconds or 0)
        code, text = "likely_original", "Likely the original version"
    else:
        pick = max(open_features, key=lambda t: t.duration_seconds or 0)
        code, text = "longest", "Longest feature-length track"
    if len(open_features) == 1:
        code, text = "longest", "The only feature-length track"
    for title in open_features:
        if title is pick:
            plans.append(
                plan(
                    title,
                    "features",
                    "feature",
                    Reason(code, text, {"minutes": _minutes(title.duration_seconds)}),
                )
            )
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
    return pick.id


def _plan_episodes(titles: list[Any], plans: list[TrackPlan]) -> None:
    """Fill in TV tracks' match reasons, flagging an episode two tracks claim."""
    by_id = {t.id: t for t in titles}
    claims: dict[str, list[int]] = defaultdict(list)
    for p in plans:
        if p.group == "episodes" and p.state in ("review", "matched"):
            episode = by_id[p.title_id].matched_episode
            if _is_real_episode(episode):
                claims[episode.upper()].append(p.title_id)
    for p in plans:
        if p.group != "episodes" or p.state not in ("review", "matched"):
            continue
        title = by_id[p.title_id]
        episode = (title.matched_episode or "").upper()
        if not _is_real_episode(episode):
            continue
        others = [by_id[i].title_index for i in claims[episode] if i != p.title_id]
        confidence = round((title.match_confidence or 0.0) * 100)
        source = getattr(title, "match_source", None)
        evidence = {"episode": episode, "confidence": confidence, "source": source}
        if others:
            p.reason = Reason(
                "episode_conflict",
                f"{episode} is also claimed by #{', #'.join(map(str, others))}",
                {**evidence, "also_indices": others},
            )
            p.suggested_action = "assign"
        elif p.state == "matched" or (title.match_confidence or 0.0) >= LOW_CONFIDENCE:
            p.reason = Reason("matched", f"Matched {episode} ({confidence}%)", evidence)
            p.suggested_action = "keep"
        else:
            p.reason = Reason("low_confidence", f"Best guess {episode} at {confidence}%", evidence)
            p.suggested_action = "assign"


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

    primary = _primary_action(
        job, tracks, blockers, held=held, unresolved=unresolved, feature_id=extra.get("feature_id")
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
    )


def _primary_action(
    job: Any,
    tracks: list[TrackPlan],
    blockers: list[Blocker],
    *,
    held: bool,
    unresolved: bool,
    feature_id: int | None,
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
    blocking = {b.code for b in blockers} - {"runtime_mismatch"}
    confirm = any(b.code == "runtime_mismatch" for b in blockers)
    if _value(job.content_type) == "movie":
        if feature_id is None:
            return PrimaryAction("none", "No feature-length track to file", enabled=False)
        feature = next(t for t in tracks if t.title_id == feature_id)
        others = len(tracks) - 1
        label = f"File #{feature.title_index} as the movie"
        if others:
            label += f", skip {others} other{'s' if others != 1 else ''}"
        return PrimaryAction(
            "file_movie",
            label,
            enabled="in_progress" not in blocking,
            title_id=feature_id,
            requires_confirmation=confirm,
        )
    needs = next((b for b in blockers if b.code == "needs_choice"), None)
    if needs:
        return PrimaryAction("choose", f"Choose {needs.count} more", enabled=False)
    if "episode_conflict" in blocking:
        return PrimaryAction("fix_conflicts", "Fix the conflict", enabled=False)
    episodes = sum(1 for t in tracks if t.suggested_action == "keep")
    extras = sum(1 for t in tracks if t.suggested_action == "extra")
    label = f"File {episodes} episode{'s' if episodes != 1 else ''}"
    if extras:
        label += f" and {extras} extra{'s' if extras != 1 else ''}"
    return PrimaryAction("file_episodes", label, enabled=bool(episodes or extras) and not blocking)
