"""Quick approve: whether a disc can be added to the library in one tap, and what that tap sends.

The phone alert's quick screen and the "Add to library" notification action
both ask this, so the page and the service worker can never disagree. It is
the review queue's "approve all" rule (``sureApproval`` in
``frontend/src/v2/review/decisions.ts``) made stricter, with the user's
standing review rules:

- An episode already in the library is skipped (kept as it is) and listed as
  skipped; the tap is the approval of that skip. Nothing is ever replaced from
  here: replacing stays on the full review page, beside the comparison.
- A film already in the library is refused: skipping or replacing a whole film
  is for the full review page.
- Anything that wants a person's look refuses with a short reason: a blocker
  (identity, runtime, conflicts, failed rips, unknown season, work in
  progress), a track to choose, a low-confidence or unmatched match, a box-set
  film named from its length, a path Engram can't work out, or nothing new to
  add.

Pure: it reads a review plan, the job and what the destination preview found,
and touches nothing.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from app.core.review_plan import ReviewPlan, TrackPlan

_EPISODE = re.compile(r"^S\d+E\d+", re.IGNORECASE)

# TV: the one blocker the quick path answers itself (skip, the default).
_TV_ALLOWED_BLOCKERS = frozenset({"library_conflict"})


@dataclass(frozen=True)
class QuickItem:
    """One track in the summary: what it becomes, or why it is left out."""

    title_id: int
    title_index: int
    label: str
    why: str = ""


@dataclass(frozen=True)
class QuickDecision:
    """The answer. ``ready`` false carries ``reason``, a short sentence for the user."""

    ready: bool
    reason: str | None = None
    kind: Literal["movie", "tv"] | None = None
    adding: list[QuickItem] = field(default_factory=list)
    skipping: list[QuickItem] = field(default_factory=list)
    # movie: the feature to add; tv: the batch to send.
    movie_title_id: int | None = None
    decisions: list[dict[str, Any]] = field(default_factory=list)
    # file_movie: other rips the add deletes from staging.
    deletes_rips: int = 0
    # Changes whenever what the tap would send changes.
    digest: str = ""


def _refuse(reason: str, **kw: Any) -> QuickDecision:
    return QuickDecision(ready=False, reason=reason, **kw)


def is_episode(code: str | None) -> bool:
    return bool(code) and bool(_EPISODE.match(code or ""))


def suggested_code(track: TrackPlan) -> str | None:
    """``suggestedCode``: what the server suggests for a track, or None when it needs a choice."""
    action = track.suggested_action
    if action in ("keep", "resolve"):
        return track.matched_episode if is_episode(track.matched_episode) else None
    if action == "extra":
        return "extra"
    if action == "discard":
        return "skip"
    if action == "assign":
        if track.reason.code == "episode_conflict" and is_episode(track.matched_episode):
            return track.matched_episode
        return None
    return None


def is_decidable(track: TrackPlan) -> bool:
    """``isDecidable``: a TV track awaiting review, or matched as an episode or an extra."""
    return track.state == "review" or (
        track.state == "matched" and track.group in ("episodes", "extras")
    )


def is_feature_candidate(track: TrackPlan) -> bool:
    return track.group in ("features", "alternates") and track.state in ("review", "matched")


def destinations_to_check(plan: ReviewPlan) -> list[tuple[int, str | None]]:
    """(title_id, code) pairs to ask the destination preview about: what the tap would add."""
    if plan.content_type == "tv":
        out: list[tuple[int, str | None]] = []
        for track in plan.tracks:
            if is_decidable(track):
                code = suggested_code(track)
                if code:
                    out.append((track.title_id, code))
        return out
    feature = plan.primary_action.title_id
    return [(feature, None)] if feature is not None else []


def _box_set_by_length(job: Any) -> bool:
    raw = getattr(job, "box_set_json", None)
    if not raw:
        return False
    try:
        note = json.loads(raw)
    except (TypeError, ValueError):
        return False
    return isinstance(note, dict) and note.get("picked_by") == "runtime"


def _digest(kind: str, movie_title_id: int | None, decisions: list[dict[str, Any]]) -> str:
    raw = json.dumps([kind, movie_title_id, decisions], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _plural(count: int, noun: str) -> str:
    return f"{count} {noun}{'s' if count != 1 else ''}"


def decide(
    plan: ReviewPlan,
    job: Any,
    in_library: dict[int, bool] | None = None,
    problems: dict[int, str] | None = None,
) -> QuickDecision:
    """Whether ``plan`` can be approved in one tap, and exactly what that sends.

    ``in_library``: by title id, whether the destination preview found a file
    already where the track would go. ``problems``: by title id, why no path
    could be worked out. A track missing from ``in_library`` counts as not
    there, so call ``destinations_to_check`` first and pass every answer.
    """
    in_library = in_library or {}
    problems = problems or {}
    if plan.job_state != "review_needed":
        return _refuse("This disc is not waiting for review any more.")
    if _box_set_by_length(job):
        return _refuse("The box set named this film from its length. Check it first.")
    action = plan.primary_action
    if action.code == "start_rip":
        return _refuse("Held before the rip. Start it from the full review.")
    if action.code == "identify":
        return _refuse("Confirm which disc this is first.")
    if plan.content_type == "movie":
        return _decide_movie(plan, in_library, problems)
    if plan.content_type == "tv":
        return _decide_tv(plan, in_library, problems)
    return _refuse("Engram isn't sure whether this is a film or a show.")


def _decide_movie(
    plan: ReviewPlan, in_library: dict[int, bool], problems: dict[int, str]
) -> QuickDecision:
    action = plan.primary_action
    if plan.blockers:
        return _refuse(plan.blockers[0].text)
    if action.code != "file_movie" or not action.enabled or action.title_id is None:
        return _refuse(action.label if action.label else "Needs a look on the full review.")
    if action.requires_confirmation:
        return _refuse("The length doesn't match. Check it first.")
    candidates = [t for t in plan.tracks if is_feature_candidate(t)]
    if len(candidates) != 1:
        return _refuse(f"{len(candidates)} tracks could be the film. Pick one first.")
    feature = next((t for t in plan.tracks if t.title_id == action.title_id), None)
    if feature is None:
        return _refuse("Needs a look on the full review.")
    if in_library.get(feature.title_id):
        return _refuse("This film is already in the library. Compare it on the full review.")
    if problems.get(feature.title_id):
        return _refuse(problems[feature.title_id])

    adding = [QuickItem(feature.title_id, feature.title_index, "The film")]
    skipping: list[QuickItem] = []
    for track in plan.tracks:
        if track.title_id == feature.title_id or track.state not in ("review", "matched"):
            continue
        if track.reason.code == "held_extra":
            adding.append(QuickItem(track.title_id, track.title_index, "Extra"))
        elif track.group in ("features", "alternates", "extras"):
            skipping.append(
                QuickItem(track.title_id, track.title_index, "Not added", track.reason.text)
            )
    return QuickDecision(
        ready=True,
        kind="movie",
        adding=adding,
        skipping=skipping,
        movie_title_id=feature.title_id,
        deletes_rips=action.deletes_rips,
        digest=_digest("movie", feature.title_id, []),
    )


def _decide_tv(
    plan: ReviewPlan, in_library: dict[int, bool], problems: dict[int, str]
) -> QuickDecision:
    other = [b for b in plan.blockers if b.code not in _TV_ALLOWED_BLOCKERS]
    if other:
        return _refuse(other[0].text)
    if plan.primary_action.code not in ("file_episodes", "resolve_conflict"):
        return _refuse(plan.primary_action.label or "Needs a look on the full review.")

    adding: list[QuickItem] = []
    skipping: list[QuickItem] = []
    decisions: list[dict[str, Any]] = []
    untouched: list[dict[str, Any]] = []
    claims: dict[str, list[int]] = {}
    unresolved = 0
    for track in plan.tracks:
        if not is_decidable(track):
            continue
        code = suggested_code(track)
        if code is None:
            if track.state == "review" and track.suggested_action != "rerip":
                unresolved += 1
            continue
        there = is_episode(code) and (
            (track.suggested_action == "resolve" and code == suggested_code(track))
            or in_library.get(track.title_id) is True
        )
        if there:
            # Skip, the default: the library keeps its copy and this rip is discarded.
            decisions.append(
                {"title_id": track.title_id, "episode_code": code, "conflict_resolution": "skip"}
            )
            skipping.append(
                QuickItem(track.title_id, track.title_index, code.upper(), "Already in the library")
            )
            continue
        doubtful = track.reason.code not in ("matched", "extra") and code not in ("extra", "skip")
        if doubtful:
            return _refuse(f"Track #{track.title_index}: {track.reason.text}.")
        if problems.get(track.title_id) and code != "skip":
            return _refuse(f"Track #{track.title_index}: {problems[track.title_id]}")
        if is_episode(code):
            upper = code.upper()
            season = re.match(r"^S\d+", upper)
            for part in re.findall(r"E\d+", upper):
                claims.setdefault(f"{season.group(0) if season else ''}{part}", []).append(
                    track.title_id
                )
            adding.append(QuickItem(track.title_id, track.title_index, upper))
        elif code == "extra":
            adding.append(QuickItem(track.title_id, track.title_index, "Extra"))
        else:
            skipping.append(
                QuickItem(track.title_id, track.title_index, "Discarded", track.reason.text)
            )
        decision = {"title_id": track.title_id, "episode_code": code}
        (decisions if track.state == "review" else untouched).append(decision)
    if not decisions:
        decisions = untouched
    if unresolved:
        return _refuse(
            f"{_plural(unresolved, 'track')} still need{'s' if unresolved == 1 else ''} an episode."
        )
    if any(len(ids) > 1 for ids in claims.values()):
        return _refuse("Two tracks have the same episode.")
    if not adding:
        return _refuse("Nothing new to add: it is all in the library already.")
    if not decisions:
        return _refuse("Nothing to send.")
    return QuickDecision(
        ready=True,
        kind="tv",
        adding=adding,
        skipping=skipping,
        decisions=decisions,
        digest=_digest("tv", None, decisions),
    )
