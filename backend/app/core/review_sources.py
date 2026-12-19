"""Who had a say: the sources behind a disc's identity and a track's episode (v2).

The review page shows one small badge per source that ran and left evidence
(``AI 95%``, ``Dialogue 72%``, ``DiscDB``, ``You``) with a few detail rows, so a
reviewer can see where a pick came from while making the call.

Pure and read-only: every builder reads fields the pipeline already stored on
the job or title and returns a ``Source`` or ``None``. Nothing here decides
anything. Rules every builder keeps:

- A source is listed only when it left evidence. A stored field that is
  missing or not valid JSON skips that source; it never breaks the plan.
- A confidence is shown only where the source measured one. A DiscDB or disc
  network hit, a runtime rule and a person's choice carry ``None`` (their
  stored figures are constants, not measurements).
- A track shows its source's ORIGINAL confidence (``match_details``,
  ``auto_choice_json``), never the 1.0 review writes once a person decides.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Literal

from app.core.episode_codes import format_episode_code, normalize_episode_code, parse_episode_code
from app.matcher.llm_episode_matcher import suggested_episodes

# picked: the current answer came from this source. agrees / disagrees: it
# named the same / another answer. unsure: it ran and could not say. info: it
# ran but answers a different question (a runtime rule, a skipped track).
SourceStance = Literal["picked", "agrees", "disagrees", "unsure", "info"]

# Identity sources that mean a person named the disc (choice_record).
_USER_IDENTITY = frozenset({"manual", "manual_correction", "user"})
# Track match_source values by badge.
_DISCDB_MATCH = frozenset({"discdb", "hash_match", "name_search", "network_disc"})
# Longest reason text kept for a detail row.
_REASON_CHARS = 160


@dataclass
class SourceDetail:
    label: str
    value: str


@dataclass
class Source:
    key: str
    label: str
    confidence: float | None
    stance: SourceStance
    summary: str
    details: list[SourceDetail] = field(default_factory=list)


# --- small readers -------------------------------------------------------------


def load_dict(raw: Any) -> dict | None:
    """A stored JSON object, or None when absent, unreadable or not an object."""
    if not raw:
        return None
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _load_list(raw: Any) -> list | None:
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, list) else None


def _number(value: Any) -> float | None:
    """A real 0..1 confidence, or None."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if 0 <= value <= 1 else None


def _pct(value: float) -> str:
    return f"{round(value * 100)}%"


def _short(text: Any, limit: int = _REASON_CHARS) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _code(value: Any) -> str | None:
    """``S1E3`` → ``S01E03``; None for anything that isn't an episode code."""
    if not isinstance(value, str) or not parse_episode_code(value):
        return None
    return normalize_episode_code(value)


def _same_code(a: str | None, b: str | None) -> bool:
    return bool(a and b and _code(a) == _code(b))


def _value(value: Any) -> Any:
    return getattr(value, "value", value)


def _assignment_words(episode: Any, is_extra: bool) -> str:
    """How a track's assignment reads: ``S01E03``, ``an extra``, ``discarded``."""
    code = _code(episode)
    if code:
        return code
    if episode == "skip":
        return "discarded"
    if is_extra or episode == "extra":
        return "an extra"
    return "nothing"


def _stance_for(episode: str | None, current: str | None, picked: bool) -> SourceStance:
    if picked:
        return "picked"
    if not episode:
        return "unsure"
    return "agrees" if _same_code(episode, current) else "disagrees"


def _match_badge(match_source: str | None) -> str | None:
    """The badge key that set a track's current match."""
    source = match_source or ""
    if source == "user":
        return "you"
    if source == "ai_llm":
        return "ai"
    if source == "engram":
        return "dialogue"
    if source == "engram_chromaprint":
        return "fingerprint"
    if source in _DISCDB_MATCH or source.startswith("discdb"):
        return "discdb"
    return None


# --- a track's episode ---------------------------------------------------------


def _track_context(title: Any) -> tuple[dict, dict | None, str | None, str | None]:
    """(match_details, auto_choice, current episode, badge that set it)."""
    details = load_dict(getattr(title, "match_details", None)) or {}
    auto = load_dict(getattr(title, "auto_choice_json", None))
    current = _code(getattr(title, "matched_episode", None))
    by = _match_badge(getattr(title, "match_source", None))
    if by == "you" or (auto is not None and by in (None, "ai")):
        # A person decided (accepting the AI's answer included): Engram's own
        # pick is the one recorded before that.
        by = "you"
    return details, auto, current, by


def _engram_pick(title: Any, auto: dict | None) -> tuple[str | None, str | None]:
    """(badge, episode) of Engram's own pick, before any person's choice."""
    if auto is not None:
        return _match_badge(auto.get("source")), _code(auto.get("matched_episode"))
    by = _match_badge(getattr(title, "match_source", None))
    return by, _code(getattr(title, "matched_episode", None))


def track_dialogue_source(title: Any) -> Source | None:
    """The speech/subtitle matcher (or its audio-fingerprint pre-pass)."""
    details, auto, current, by = _track_context(title)
    confidence = _number(details.get("confidence"))
    runner_ups = details.get("runner_ups")
    runner_ups = (
        [r for r in runner_ups if isinstance(r, dict)] if isinstance(runner_ups, list) else []
    )
    votes, target = details.get("vote_count"), details.get("target_votes")
    has_votes = isinstance(votes, int) and isinstance(target, int) and target > 0
    if confidence is None and not runner_ups and not has_votes:
        return None
    fingerprint = bool(details.get("chromaprint_accepted"))
    key = "fingerprint" if fingerprint else "dialogue"

    engram_by, engram_episode = _engram_pick(title, auto)
    # runner_ups[0] is the matcher's own winner; else the pick it set.
    episode = _code(runner_ups[0].get("episode")) if runner_ups else None
    if episode is None and engram_by == key:
        episode = engram_episode
    if confidence is None and engram_by == key:
        # Older records: the confidence Engram set, never review's 1.0.
        source = (
            auto if auto is not None else {"confidence": getattr(title, "match_confidence", None)}
        )
        confidence = _number(source.get("confidence"))

    rows: list[SourceDetail] = []
    if has_votes:
        rows.append(SourceDetail("Samples", f"{votes} of {target} matched"))
    for other in runner_ups[1:3]:
        code = _code(other.get("episode"))
        conf = _number(other.get("confidence"))
        if code:
            rows.append(
                SourceDetail("Next best", f"{code} {_pct(conf)}" if conf is not None else code)
            )
    language = details.get("match_language")
    if isinstance(language, str) and language:
        rows.append(SourceDetail("Language", language))
    if details.get("uncalibrated_language"):
        rows.append(SourceDetail("Held", "Not calibrated for this language"))
    multi = details.get("multi_episode")
    if isinstance(multi, dict) and multi.get("is_multi_episode"):
        codes = [c for c in (_code(c) for c in multi.get("codes") or []) if c]
        rows.append(SourceDetail("Several episodes", ", ".join(codes) or "Yes"))

    summary = f"Best match {episode}" if episode else "No clear match"
    return Source(
        key=key,
        label="Fingerprint" if fingerprint else "Dialogue",
        confidence=confidence,
        stance=_stance_for(episode, current, by == key),
        summary=summary,
        details=rows,
    )


def track_ai_source(title: Any, season: int | None) -> Source | None:
    """The AI's episode suggestion (automatic or "Ask the AI")."""
    details, _auto, current, by = _track_context(title)
    suggestion = details.get("llm_suggestion")
    if not isinstance(suggestion, dict):
        return None
    number = suggestion.get("episode")
    confidence = _number(suggestion.get("confidence"))
    if isinstance(number, bool) or not isinstance(number, int):
        number = None
    if number is None and confidence is None:
        return None
    # A file the AI said holds several episodes: the whole run.
    numbers = suggested_episodes(suggestion) or []
    if number is None:
        episode, words = None, "No pick"
    elif season is not None:
        episode = format_episode_code(season, numbers)
        words = episode
    elif len(numbers) > 1:
        episode, words = None, f"Episodes {numbers[0]} to {numbers[-1]}"
    else:
        episode, words = None, f"Episode {number}"

    rows: list[SourceDetail] = []
    reason = suggestion.get("reasoning")
    if isinstance(reason, str) and reason.strip():
        rows.append(SourceDetail("Why", _short(reason)))
    runner = suggestion.get("runner_up")
    if isinstance(runner, dict) and isinstance(runner.get("episode"), int):
        conf = _number(runner.get("confidence"))
        name = f"E{runner['episode']:02d}"
        rows.append(SourceDetail("Next best", f"{name} {_pct(conf)}" if conf is not None else name))
    evidence = suggestion.get("evidence")
    if isinstance(evidence, list) and number is not None:
        quotes = [e for e in evidence if isinstance(e, dict) and e.get("episode") in numbers]
        found = sum(1 for e in quotes if e.get("verified") is True)
        rows.append(SourceDetail("Quotes", f"{found} of {len(quotes)} found in the dialogue"))
    if details.get("ai_auto_accepted"):
        rows.append(SourceDetail("Accepted", "Without review"))
    model = suggestion.get("model")
    if isinstance(model, str) and model:
        rows.append(SourceDetail("Model", _short(model, 40)))

    picked = by == "ai"
    if episode is None:
        stance: SourceStance = "unsure" if number is None else "info"
    else:
        stance = _stance_for(episode, current, picked)
    return Source(
        key="ai",
        label="AI",
        confidence=confidence,
        stance=stance,
        summary=f"Suggests {words}" if number is not None else "No pick",
        details=rows,
    )


def track_discdb_source(title: Any) -> Source | None:
    """TheDiscDB's (or the disc network's) mapping of this track by disc order."""
    details, _auto, current, by = _track_context(title)
    record = load_dict(getattr(title, "discdb_match_details", None))
    disagreement = details.get("discdb_disagreement")
    if record is None and isinstance(disagreement, dict):
        record = {
            "source": disagreement.get("discdb_source"),
            "episode_title": disagreement.get("discdb_episode_title"),
            "matched_episode": disagreement.get("discdb_episode"),
            "title_type": disagreement.get("discdb_title_type"),
        }
    if record is None:
        return None
    episode = _code(record.get("matched_episode"))
    title_type = record.get("title_type")
    if not episode and not (isinstance(title_type, str) and title_type):
        return None

    rows: list[SourceDetail] = []
    name = record.get("episode_title")
    if isinstance(name, str) and name.strip():
        rows.append(SourceDetail("Title", _short(name, 60)))
    origin = "Engram disc network" if record.get("source") == "network_disc" else "TheDiscDB"
    rows.append(SourceDetail("From", origin))
    rows.append(SourceDetail("Matched by", "Track order on the disc"))
    if getattr(title, "discdb_flagged", False):
        flag = getattr(title, "discdb_flag_reason", None)
        rows.append(SourceDetail("Flagged", _short(flag, 80) if flag else "Marked wrong"))

    summary = f"Lists {episode}" if episode else f"Lists it as {_short(title_type, 30).lower()}"
    if episode:
        stance = _stance_for(episode, current, by == "discdb")
    else:
        stance = "info"
    return Source(
        key="discdb",
        label="DiscDB",
        confidence=None,
        stance=stance,
        summary=summary,
        details=rows,
    )


_RULES = {
    "duplicate_of": "Same video as another track",
    "alternate_of": "Alternate version of another track",
}


def track_heuristics_source(title: Any) -> Source | None:
    """Engram's runtime and duplicate rules, for a track they set aside."""
    details = load_dict(getattr(title, "match_details", None)) or {}
    reason = details.get("reason")
    rule: str | None = None
    if details.get("auto_skipped"):
        rule = next((text for key, text in _RULES.items() if key in details), "Runtime")
    elif details.get("auto_sorted") == "extras":
        rule = "Runtime"
    elif reason == "Play All concatenation title":
        rule = "Play All"
        reason = "The episodes joined into one track"
    if rule is None:
        return None
    rows = [SourceDetail("Rule", rule)]
    minutes = round((getattr(title, "duration_seconds", 0) or 0) / 60)
    rows.append(SourceDetail("Length", f"{minutes} min"))
    return Source(
        key="heuristics",
        label="Heuristics",
        confidence=None,
        stance="info",
        summary=_short(reason or "Set aside", 80),
        details=rows,
    )


_ENGRAM_LABELS = {
    "dialogue": "Dialogue",
    "fingerprint": "Fingerprint",
    "ai": "AI",
    "discdb": "DiscDB",
}


def track_user_source(title: Any) -> Source | None:
    """A person's choice for this track, with what Engram had before it."""
    _details, auto, _current, by = _track_context(title)
    if by != "you":
        return None
    words = _assignment_words(
        getattr(title, "matched_episode", None), getattr(title, "is_extra", False)
    )
    if (
        _value(getattr(title, "state", None)) == "failed"
        and getattr(title, "matched_episode", None) == "skip"
    ):
        words = "discarded"
    summary = (
        f"You chose {words}"
        if _code(getattr(title, "matched_episode", None))
        else ("You discarded it" if words == "discarded" else f"You made it {words}")
    )
    rows: list[SourceDetail] = []
    if auto is not None:
        had = _assignment_words(auto.get("matched_episode"), bool(auto.get("is_extra")))
        parts = [had]
        source = _ENGRAM_LABELS.get(_match_badge(auto.get("source")) or "")
        if source:
            parts.append(source)
        conf = _number(auto.get("confidence"))
        if conf is not None and had != "nothing" and source not in ("DiscDB", None):
            parts.append(_pct(conf))
        rows.append(SourceDetail("Engram had", " · ".join(parts)))
    return Source(
        key="you", label="You", confidence=None, stance="picked", summary=summary, details=rows
    )


def track_sources(title: Any, season: int | None) -> list[Source]:
    """Every source with a say on one track, the one that picked it first."""
    built = [
        _safe(track_user_source, title),
        _safe(track_ai_source, title, season),
        _safe(track_dialogue_source, title),
        _safe(track_discdb_source, title),
        _safe(track_heuristics_source, title),
    ]
    return _ordered([s for s in built if s is not None])


def _safe(build, *args):
    """A builder's source, or None when a stored value has an unexpected shape."""
    try:
        return build(*args)
    except (TypeError, ValueError, AttributeError, KeyError):
        return None


def _ordered(sources: list[Source]) -> list[Source]:
    return sorted(sources, key=lambda s: 0 if s.stance == "picked" else 1)


# --- the disc's identity -------------------------------------------------------


def _kind_words(content_type: Any) -> str:
    kind = _value(content_type)
    return "TV show" if kind == "tv" else "Movie" if kind == "movie" else "Unknown kind"


def _identity_words(name: Any, year: Any = None, season: Any = None, kind: Any = None) -> str:
    text = str(name or "").strip() or "No name"
    if year:
        text += f" ({year})"
    if _value(kind) == "tv" and isinstance(season, int):
        text += f" · season {season}"
    return text


def _engram_identity(job: Any) -> tuple[dict | None, str, float | None]:
    """(Engram's own identity before a correction or None, its source, its confidence)."""
    auto = load_dict(getattr(job, "auto_identity_json", None))
    if auto is not None:
        return auto, str(auto.get("source") or ""), _number(auto.get("confidence"))
    source = str(getattr(job, "classification_source", None) or "")
    return None, source, _number(getattr(job, "classification_confidence", None))


def _same_identity(job: Any, tmdb_id: Any, name: Any) -> bool | None:
    """Does an answer name the disc as it stands? None when it can't be told."""
    current_id = getattr(job, "tmdb_id", None)
    if isinstance(tmdb_id, int) and current_id is not None:
        return tmdb_id == current_id
    current = (getattr(job, "detected_title", None) or "").strip().lower()
    if name and current:
        return str(name).strip().lower() == current
    return None


def _versus(job: Any, tmdb_id: Any, name: Any, picked: bool) -> SourceStance:
    if picked:
        return "picked"
    same = _same_identity(job, tmdb_id, name)
    return "info" if same is None else "agrees" if same else "disagrees"


def identity_classification_sources(job: Any, *, ai_applied: bool = False) -> list[Source]:
    """How Engram named the disc on its own: label rules, TMDB, DiscDB, the network.

    ``ai_applied``: the AI's answer was applied (which records it as a
    correction), so the current name is the AI's, not a person's.
    """
    auto, source, confidence = _engram_identity(job)
    corrected = auto is not None or source in _USER_IDENTITY
    # Engram's pick: the recorded copy after a correction, else the job itself.
    pick = auto or {
        "title": getattr(job, "detected_title", None),
        "tmdb_id": getattr(job, "tmdb_id", None),
        "tmdb_name": getattr(job, "tmdb_name", None),
        "year": getattr(job, "tmdb_year", None),
        "content_type": _value(getattr(job, "content_type", None)),
        "season": getattr(job, "detected_season", None),
    }
    name = pick.get("tmdb_name") or pick.get("title")
    words = _identity_words(name, pick.get("year"), pick.get("season"), pick.get("content_type"))
    kind = _kind_words(pick.get("content_type"))
    stance = _versus(job, pick.get("tmdb_id"), name, not corrected)
    out: list[Source] = []

    if source in ("heuristic", "tmdb+heuristic"):
        rows = [SourceDetail("Kind", kind)]
        label = (getattr(job, "volume_label", None) or "").strip()
        if label:
            rows.append(SourceDetail("Disc label", _short(label, 60)))
        if isinstance(pick.get("season"), int):
            rows.append(SourceDetail("Season", str(pick["season"])))
        if source == "tmdb+heuristic":
            rows.append(SourceDetail("Note", "Raised because TMDB agreed"))
        out.append(
            Source(
                "heuristics",
                "Heuristics",
                confidence,
                stance,
                f"{kind} from label and runtimes",
                rows,
            )
        )
        if source == "tmdb+heuristic":
            out.append(
                Source(
                    "tmdb",
                    "TMDB",
                    None,
                    "agrees" if stance == "picked" else stance,
                    words,
                    _tmdb_rows(pick),
                )
            )
    elif source == "tmdb":
        out.append(Source("tmdb", "TMDB", confidence, stance, words, _tmdb_rows(pick)))
    elif source.startswith("discdb_"):
        how = "Disc fingerprint" if source == "discdb_hash_match" else "Name search"
        rows = [SourceDetail("Matched by", how)]
        slug = getattr(job, "discdb_slug", None)
        if slug:
            disc = getattr(job, "discdb_disc_slug", None)
            rows.append(SourceDetail("Entry", f"{slug} {disc}" if disc else str(slug)))
        out.append(Source("discdb", "DiscDB", None, stance, words, rows))
    elif source == "fingerprint_network":
        rows = [
            SourceDetail("Matched by", "Disc fingerprint"),
            SourceDetail("From", "Engram disc network"),
        ]
        out.append(Source("network", "Network", None, stance, words, rows))
    elif source == "ai":
        rows = [SourceDetail("Note", "Named from the AI's reading of the disc")]
        out.append(Source("ai_name", "AI", None, stance, words, rows))
    elif source == "staging_import":
        rows = [SourceDetail("Note", "Named from the imported folder")]
        out.append(Source("import", "Import", None, stance, words, rows))
    elif source == "box_set":
        out.append(Source("set", "Set", None, stance, words, _box_set_rows(job)))

    if corrected and not ai_applied:
        current = _identity_words(
            getattr(job, "tmdb_name", None) or getattr(job, "detected_title", None),
            getattr(job, "tmdb_year", None),
            getattr(job, "detected_season", None),
            getattr(job, "content_type", None),
        )
        rows = [SourceDetail("Engram had", words)] if auto is not None else []
        out.insert(0, Source("you", "You", None, "picked", f"You named it {current}", rows))
    return out


_SET_SEASON_FROM = {
    "label": "Disc label",
    "discdb": "TheDiscDB",
    "next": "Next missing in the set",
}


def _box_set_rows(job: Any) -> list[SourceDetail]:
    """What the active box set supplied (``box_set_json``)."""
    note = load_dict(getattr(job, "box_set_json", None)) or {}
    rows: list[SourceDetail] = []
    if note.get("set_name"):
        rows.append(SourceDetail("Set", _short(note["set_name"], 60)))
    if isinstance(note.get("season"), int):
        rows.append(SourceDetail("Season", str(note["season"])))
    if note.get("season_source") in _SET_SEASON_FROM:
        rows.append(SourceDetail("Season from", _SET_SEASON_FROM[note["season_source"]]))
    if isinstance(note.get("disc_number"), int):
        rows.append(SourceDetail("Disc", str(note["disc_number"])))
    if note.get("picked_by") == "runtime":
        rows.append(SourceDetail("Picked by", "Runtime fits the one film still missing"))
        rows.append(SourceDetail("Note", "Named from its length. Check it before adding."))
    elif note.get("picked_by") == "candidate":
        rows.append(SourceDetail("Picked by", "A match that is in the set"))
    return rows


def _tmdb_rows(pick: dict) -> list[SourceDetail]:
    rows = [SourceDetail("Kind", _kind_words(pick.get("content_type")))]
    if pick.get("tmdb_id") is not None:
        rows.append(SourceDetail("TMDB id", str(pick["tmdb_id"])))
    return rows


def identity_ai_source(job: Any) -> Source | None:
    """The AI identity check (``ai_identity_json``)."""
    ai = load_dict(getattr(job, "ai_identity_json", None))
    if ai is None:
        return None
    status = ai.get("status")
    if status == "none":
        reason = ai.get("reason")
        return Source("ai", "AI", None, "unsure", _short(reason or "Not sure", 80), [])
    if status not in ("ready", "applied"):
        return None  # pending or failed: nothing to show yet
    words = _identity_words(
        ai.get("name"), ai.get("year"), ai.get("season"), ai.get("content_type")
    )
    rows: list[SourceDetail] = [SourceDetail("Kind", _kind_words(ai.get("content_type")))]
    if isinstance(ai.get("reason"), str) and ai["reason"].strip():
        rows.append(SourceDetail("Why", _short(ai["reason"])))
    if status == "applied":
        rows.append(SourceDetail("Accepted", "Without review"))
    blocked = ai.get("auto_accept_blocked")
    if isinstance(blocked, str) and blocked:
        rows.append(SourceDetail("Not auto-accepted", _short(blocked, 80)))
    picked = ai_applied(job)
    stance = _versus(job, ai.get("tmdb_id"), ai.get("name"), picked)
    return Source("ai", "AI", _number(ai.get("confidence")), stance, words, rows)


def ai_applied(job: Any) -> bool:
    """The AI identity check's answer was applied and still names the disc."""
    ai = load_dict(getattr(job, "ai_identity_json", None))
    if ai is None or ai.get("status") != "applied":
        return False
    return _same_identity(job, ai.get("tmdb_id"), ai.get("name")) is not False


def identity_dialogue_source(job: Any) -> Source | None:
    """The movie dialogue check (``dialogue_check_json``)."""
    check = load_dict(getattr(job, "dialogue_check_json", None))
    if check is None:
        return None
    verdict = check.get("verdict")
    if verdict not in ("agrees", "disagrees", "unsure"):
        return None
    rows: list[SourceDetail] = []
    words = check.get("words")
    if isinstance(words, int) and words > 0:
        rows.append(SourceDetail("Words heard", str(words)))
    current = check.get("current") if isinstance(check.get("current"), dict) else {}
    candidates = check.get("candidates") if isinstance(check.get("candidates"), list) else []
    mine = next(
        (
            c
            for c in candidates
            if isinstance(c, dict)
            and current.get("tmdb_id")
            and c.get("tmdb_id") == current.get("tmdb_id")
        ),
        None,
    )
    if mine is not None:
        heard = [str(n) for n in mine.get("names_heard") or [] if n]
        if heard:
            rows.append(SourceDetail("Names heard", _short(", ".join(heard[:5]), 80)))
        if mine.get("runtime_fits") is False:
            rows.append(SourceDetail("Runtime", "Doesn't fit"))
    suggested = check.get("suggested")
    if isinstance(suggested, dict) and suggested.get("name"):
        rows.append(
            SourceDetail("Suggests", _identity_words(suggested.get("name"), suggested.get("year")))
        )
    ai = check.get("ai")
    if isinstance(ai, dict) and _number(ai.get("confidence")) is not None:
        reason = f" · {_short(ai.get('reason'), 100)}" if ai.get("reason") else ""
        rows.append(SourceDetail("AI", f"{_pct(_number(ai['confidence']))}{reason}"))
    summary = _short(check.get("sentence") or verdict.capitalize(), 120)
    return Source("dialogue", "Dialogue", None, verdict, summary, rows)


def identity_runtime_source(job: Any) -> Source | None:
    """The runtime rule: the feature runs far from TMDB's runtime."""
    warning = getattr(job, "runtime_warning", None)
    if not warning:
        return None
    return Source("runtime", "Runtime", None, "disagrees", _short(warning, 120), [])


def identity_twins(job: Any, sources: list[Source]) -> None:
    """Same-name TMDB shows recorded at identify time: add them to TMDB's details."""
    twins = _load_list(getattr(job, "candidates_json", None)) or []
    names = [
        _identity_words(c.get("name"), c.get("year"))
        for c in twins
        if isinstance(c, dict) and c.get("name")
    ]
    if len(names) < 2:
        return
    rows = [SourceDetail("Same name", n) for n in names[:4]]
    tmdb = next((s for s in sources if s.key == "tmdb"), None)
    if tmdb is not None:
        tmdb.details.extend(rows)
        return
    sources.append(
        Source("tmdb", "TMDB", None, "unsure", f"{len(names)} titles share this name", rows)
    )


def identity_sources(job: Any) -> list[Source]:
    """Every source with a say on what the disc is, the one that picked it first."""
    applied = bool(_safe(ai_applied, job))
    sources = _safe(lambda: identity_classification_sources(job, ai_applied=applied)) or []
    for build in (identity_ai_source, identity_dialogue_source, identity_runtime_source):
        found = _safe(build, job)
        if found is not None:
            sources.append(found)
    _safe(identity_twins, job, sources)
    return _ordered(sources)
