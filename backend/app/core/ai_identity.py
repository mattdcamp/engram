"""Ask the AI which movie or show a disc holds, when identification is unsure.

Used by the ``ai_identity_suggestions`` setting. Engram collects what it knows
about the disc (volume label, the names MakeMKV gives its tracks, track lengths)
and a short list of TMDB candidates from several searches, and asks the
configured AI provider to pick one. The pick must be one of the candidates, so
the AI can only choose, never invent, an identity.

This module holds the pure parts: the evidence and candidate shapes, the
prompt, the answer's validation and the auto-accept rule. Gathering candidates
from TMDB and acting on the answer live in ``app.services.ai_identity_service``.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field

from app.core.movie_runtime import runtime_mismatch

# At most this many TMDB candidates go to the AI.
MAX_CANDIDATES = 10
# With ai_auto_accept on, a pick at least this sure that agrees with the disc's
# hard evidence is applied without waiting for a person.
AUTO_ACCEPT_MIN_CONFIDENCE = 0.9

_TRACK_SUFFIX_RE = re.compile(r"_t\d+\.mkv$", re.IGNORECASE)


@dataclass
class Candidate:
    """One TMDB identity the AI may pick."""

    content_type: str  # "movie" | "tv"
    tmdb_id: int
    name: str
    year: str = ""
    runtime_min: int | None = None  # movies
    season_count: int | None = None  # TV


@dataclass
class DiscEvidence:
    """What Engram knows about the disc."""

    volume_label: str
    track_names: list[str] = field(default_factory=list)
    # (minutes, chapters) per track, in disc order.
    tracks: list[tuple[int, int]] = field(default_factory=list)
    current_guess: str = ""
    why_unsure: str = ""

    @property
    def feature_seconds(self) -> int:
        """The longest track, in seconds: the movie's feature if it is a movie."""
        return max((m for m, _ in self.tracks), default=0) * 60


@dataclass
class Suggestion:
    """The AI's validated pick."""

    content_type: str
    tmdb_id: int
    name: str
    year: str
    season: int | None
    confidence: float
    reason: str

    def to_dict(self) -> dict:
        return asdict(self)


RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "content_type": {"type": "string", "enum": ["movie", "tv"]},
        "tmdb_id": {"type": ["integer", "null"]},
        "season": {"type": ["integer", "null"]},
        "confidence": {"type": "number"},
        "reason": {"type": "string"},
    },
    "required": ["content_type", "tmdb_id", "confidence", "reason"],
}

PROMPT_TEMPLATE = """You are identifying what a Blu-ray or DVD disc contains, so it can be filed in a media library under the right TMDB entry.

Disc evidence:
- Volume label: {volume_label}
- Names on the disc's tracks: {track_names}
- Tracks (length, chapters), in disc order: {tracks}
- Engram's guess so far: {current_guess}
- Why Engram is unsure: {why_unsure}

TMDB candidates (choose one of these ids, or null):
{candidates}

How to decide:
- Read part, volume and season markers in the label and track names: "P1" or "PT1" means Part 1, "S2D1" means season 2 disc 1, "S45" can mean season 4.5.
- A movie disc has one long feature, usually plus short extras. Compare the feature's length with each movie's runtime; extended cuts run somewhat longer than TMDB's theatrical runtime, a different film usually differs more.
- A TV disc has several tracks of similar episode length. For a show, give the season the disc holds if the evidence says so.
- Prefer the track names over a garbled volume label; they usually carry the full title.
- Only pick an id from the list. If none fits or you are unsure, answer null with a low confidence.

Respond with ONLY a JSON object:
{{"content_type": "movie" or "tv", "tmdb_id": <id or null>, "season": <number or null>, "confidence": <0 to 1>, "reason": "<one short sentence>"}}"""


def track_base_names(suggested_filenames: list[str | None]) -> list[str]:
    """The distinct names MakeMKV gives a disc's tracks, without the ``_tNN.mkv`` tail."""
    seen: list[str] = []
    for f in suggested_filenames:
        if not f:
            continue
        base = _TRACK_SUFFIX_RE.sub("", f).strip()
        if base and base not in seen:
            seen.append(base)
    return seen


def _describe_candidate(i: int, c: Candidate) -> str:
    extra = ""
    if c.content_type == "movie" and c.runtime_min:
        extra = f", runtime {c.runtime_min} min"
    elif c.content_type == "tv" and c.season_count is not None:
        extra = f", {c.season_count} season(s)"
    year = f" ({c.year})" if c.year else ""
    return f'{i}. [{c.content_type}] id={c.tmdb_id} "{c.name}"{year}{extra}'


def build_prompt(evidence: DiscEvidence, candidates: list[Candidate]) -> str:
    tracks = ", ".join(f"{m} min ({ch} ch)" for m, ch in evidence.tracks) or "unknown"
    return PROMPT_TEMPLATE.format(
        volume_label=evidence.volume_label or "(none)",
        track_names="; ".join(evidence.track_names) or "(none)",
        tracks=tracks,
        current_guess=evidence.current_guess or "(none)",
        why_unsure=evidence.why_unsure or "(not given)",
        candidates="\n".join(_describe_candidate(i, c) for i, c in enumerate(candidates, 1)),
    )


def validate_answer(raw: dict | None, candidates: list[Candidate]) -> Suggestion | None:
    """Turn the AI's JSON into a Suggestion, or None when it is unusable.

    The pick must be one of ``candidates``; the candidate's own type wins over the
    type the AI wrote, and a season is kept only for a show.
    """
    if not isinstance(raw, dict):
        return None
    tmdb_id = raw.get("tmdb_id")
    if isinstance(tmdb_id, bool) or tmdb_id is None:
        return None
    try:
        tmdb_id = int(tmdb_id)
    except (TypeError, ValueError):
        return None
    wanted_type = raw.get("content_type")
    matches = [c for c in candidates if c.tmdb_id == tmdb_id]
    if not matches:
        return None
    pick = next((c for c in matches if c.content_type == wanted_type), matches[0])
    try:
        confidence = float(raw.get("confidence") or 0.0)
    except (TypeError, ValueError):
        confidence = 0.0
    confidence = min(max(confidence, 0.0), 1.0)
    season = None
    if pick.content_type == "tv":
        s = raw.get("season")
        if isinstance(s, int) and not isinstance(s, bool) and s >= 0:
            season = s
    reason = str(raw.get("reason") or "").strip()[:300]
    return Suggestion(
        content_type=pick.content_type,
        tmdb_id=pick.tmdb_id,
        name=pick.name,
        year=pick.year,
        season=season,
        confidence=confidence,
        reason=reason,
    )


def auto_accept_blocker(
    suggestion: Suggestion, candidates: list[Candidate], evidence: DiscEvidence
) -> str | None:
    """Why a pick may not be applied without a person, or None when it may.

    It must be at least AUTO_ACCEPT_MIN_CONFIDENCE sure and agree with the disc's
    hard evidence: a movie's TMDB runtime is known and the feature is within the
    runtime window; a show's season, when given, exists on TMDB.
    """
    if suggestion.confidence < AUTO_ACCEPT_MIN_CONFIDENCE:
        return f"confidence {suggestion.confidence:.0%} is under {AUTO_ACCEPT_MIN_CONFIDENCE:.0%}"
    pick = next(
        (
            c
            for c in candidates
            if c.tmdb_id == suggestion.tmdb_id and c.content_type == suggestion.content_type
        ),
        None,
    )
    if pick is None:
        return "pick is not a candidate"
    if pick.content_type == "movie":
        if not pick.runtime_min or not evidence.feature_seconds:
            return "no runtime to check the feature against"
        if runtime_mismatch(evidence.feature_seconds, pick.runtime_min) is not None:
            return (
                f"feature is {evidence.feature_seconds // 60} min, "
                f"the movie runs {pick.runtime_min} min"
            )
        return None
    if suggestion.season is not None and pick.season_count is not None:
        if suggestion.season > pick.season_count:
            return f"the show has no season {suggestion.season}"
    return None
