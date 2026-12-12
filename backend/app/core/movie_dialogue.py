"""Check a movie's identity against its dialogue (``movie_dialogue_check``).

Movies are identified from the disc's volume label, which is often wrong: the
``Harry Potter_DeathlyHallowsP1`` disc was filed as Part 2, ``FANTASTIC_BEASTS``
as the documentary "Fantastic Beasts: A Natural History". With the setting on,
Engram listens to the ripped feature before filing it: three short clips are
transcribed with the TV matcher's speech-to-text, and the transcript is weighed
against a shortlist of real TMDB movies by the character names it mentions, by
the AI (when one is configured) and by runtime.

This module holds the pure parts: where to sample, which character names are
distinctive, the evidence per candidate, the AI prompt and its validation, and
the verdict. The I/O (ffmpeg/ASR, TMDB, the AI call, the job) lives in
``app.services.movie_dialogue_service``.

The verdict is conservative. ``disagrees`` holds the movie for review, so it
needs clear evidence for one other real movie; anything less is ``unsure``,
which changes nothing.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from app.core.movie_runtime import runtime_mismatch

# Clips: where in the feature (fraction of its length) and how long. 30-70%
# skips studio logos, cold opens and credits.
SAMPLE_POSITIONS = (0.3, 0.5, 0.7)
SAMPLE_SECONDS = 90
# A feature shorter than this is not sampled.
MIN_FEATURE_SECONDS = 20 * 60
# Fewer words than this across the clips is "too little dialogue".
MIN_TRANSCRIPT_WORDS = 40
# Shortlist size, and cast entries read per candidate (billing order).
MAX_CANDIDATES = 8
MAX_CAST = 40
# Characters stored as the job's transcript excerpt.
EXCERPT_CHARS = 400

# The character-name rule: the winner needs at least this many distinctive names
# (heard in the dialogue and in no other candidate's cast) ...
NAMES_MIN_DISTINCT = 2
# ... and at least this many times as many as any other candidate.
NAMES_DOMINANCE = 2
# An AI pick counts towards a verdict only this sure (agree / disagree).
AI_MIN_CONFIDENCE_AGREE = 0.6
AI_MIN_CONFIDENCE_DISAGREE = 0.8

VERDICTS = ("agrees", "disagrees", "unsure")

# Character names never counted: too short, too common as first names or words,
# or a generic role ("Doctor", "Man #2", "Himself").
_MIN_TOKEN_LEN = 4
_COMMON_FIRST_NAMES = frozenset(
    """
    aaron adam alan albert alex alexander alice amanda amber amy andrea andrew angela anna
    anne annie anthony arthur ashley barbara benjamin betty beth bill billy bobby bonnie
    brad brandon brian bruce carl carol caroline catherine charles charlie chris christian
    christina christine christopher cindy claire daniel danny david debbie dennis diana
    diane donald donna dorothy douglas dylan edward elizabeth ellen emily emma eric eugene
    evelyn frank fred gary george gerald grace greg gregory hannah harold harry heather
    helen henry jack jacob james jamie jane janet jason jean jeff jeffrey jennifer jenny
    jeremy jerry jessica jimmy joan joe joey john johnny jonathan joseph josh joshua joyce
    julia julie justin karen kate katherine kathy keith kelly kenneth kevin kim larry laura
    lauren linda lisa louis louise lucy maria marie mark martha martin mary matt matthew
    megan melissa michael michelle mike nancy nathan nicholas nick nicole olivia pamela
    patricia patrick paul peter philip rachel ralph randy raymond rebecca richard rick
    robert roger ronald rose roy russell ruth ryan sally samuel sandra sara sarah scott sean
    sharon shirley stephanie stephen steve steven susan teresa terry thomas timothy tina
    tommy tony victoria vincent walter wayne william willie
    """.split()
)
_GENERIC_WORDS = frozenset(
    """
    additional agent alien angel anchor announcer assistant aunt baby bartender bigger
    black boss brother brown bully bystander captain chief child citizen clerk colonel
    commander cook creature crowd customer dancer darling daughter detective doctor dragon
    driver east elder extra father female first friend general ghost girl girlfriend good
    grandfather grandma grandmother grandpa green guard guest henchman herself himself host
    husband inmate interviewer jailer judge junior king lady lieutenant little lord major
    male manager mayor member mister monster mother musician narrator neighbor neighbour
    newscaster north nurse officer older owner partygoer passenger patron pilot police
    policeman president priest prince princess prisoner private professor queen receptionist
    reporter robot sailor scientist second secretary security senator senior sergeant
    servant sister soldier south stranger student survivor teacher teenager themselves
    thug tourist uncle uncredited victim villager voice waiter waitress west white wife
    witch witness wizard woman worker young younger zombie
    """.split()
)
_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z'\-]*")
_PAREN_RE = re.compile(r"\([^)]*\)|\[[^\]]*\]")


@dataclass
class MovieCandidate:
    """One real TMDB movie on the shortlist."""

    tmdb_id: int
    name: str
    year: str = ""
    runtime_min: int | None = None
    # Character names from the cast, billing order ("Rick Deckard", "Dr. Eldon Tyrell").
    characters: list[str] = field(default_factory=list)
    # Where it came from: "current", "stored", "search" or "ai".
    source: str = "search"

    def label(self) -> str:
        return f"{self.name} ({self.year})" if self.year else self.name

    def brief(self) -> dict:
        return {"tmdb_id": self.tmdb_id, "name": self.name, "year": self.year}


@dataclass
class NameEvidence:
    """The character names of one candidate heard in the dialogue."""

    tmdb_id: int
    heard: list[str] = field(default_factory=list)  # display form, first-heard order
    distinctive: list[str] = field(default_factory=list)  # heard and in no other cast


@dataclass
class AiOpinion:
    """The AI's validated answer.

    ``tmdb_id`` is a shortlist id, or None when the AI named a movie off the list
    (``other_title``/``other_year``), which the service must resolve on TMDB
    before it counts.
    """

    tmdb_id: int | None
    confidence: float
    reason: str
    other_title: str | None = None
    other_year: int | None = None


@dataclass
class Verdict:
    verdict: str  # one of VERDICTS
    sentence: str
    suggested: MovieCandidate | None = None


# --------------------------------------------------------------------------- sampling


def sample_offsets(duration_seconds: int | float | None) -> list[int]:
    """Start times (seconds) of the clips to transcribe, or [] for a short/unknown feature.

    Each clip is centred on its position and kept inside the feature.
    """
    if not duration_seconds or duration_seconds < MIN_FEATURE_SECONDS:
        return []
    duration = int(duration_seconds)
    offsets = []
    for pos in SAMPLE_POSITIONS:
        start = int(duration * pos) - SAMPLE_SECONDS // 2
        start = max(0, min(start, duration - SAMPLE_SECONDS))
        offsets.append(start)
    return offsets


def word_count(text: str) -> int:
    return len(_TOKEN_RE.findall(text or ""))


def excerpt(clips: list[str], limit: int = EXCERPT_CHARS) -> str:
    """A short excerpt of the transcript: an even share of each clip that has text."""
    texts = [" ".join(c.split()) for c in clips if c and c.strip()]
    if not texts:
        return ""
    share = max(40, limit // len(texts))
    parts = [t if len(t) <= share else t[: share - 1].rstrip() + "…" for t in texts]
    return " / ".join(parts)[:limit]


# --------------------------------------------------------------------- character names


def character_tokens(characters: list[str]) -> dict[str, str]:
    """Distinctive name tokens of a cast's characters: lowercase -> display form.

    "Rick Deckard" gives deckard (rick is a common first name); "Dr. Eldon Tyrell"
    gives eldon and tyrell; "Man #2", "Himself" and "Voice (voice)" give nothing.
    Only capitalised words count, since names are written that way in credits.
    """
    out: dict[str, str] = {}
    for raw in characters:
        if not raw:
            continue
        text = _PAREN_RE.sub(" ", raw)
        for part in re.split(r"[/,;&]| - ", text):
            for word in _TOKEN_RE.findall(part):
                word = word.strip("'-")
                if word.endswith("'s"):
                    word = word[:-2]
                low = word.lower()
                if (
                    len(low) < _MIN_TOKEN_LEN
                    or not word[0].isupper()
                    or low in _COMMON_FIRST_NAMES
                    or low in _GENERIC_WORDS
                ):
                    continue
                out.setdefault(low, word)
    return out


def _heard(token: str, transcript_lower: str) -> bool:
    return re.search(rf"(?<![a-z']){re.escape(token)}(?![a-z])", transcript_lower) is not None


def name_evidence(transcript: str, candidates: list[MovieCandidate]) -> dict[int, NameEvidence]:
    """Which of each candidate's character names the dialogue mentions.

    Whole-word, case-insensitive. A name is distinctive when no other candidate's
    cast has it, so two films sharing characters (Part 1 and Part 2) cancel out.
    """
    lower = (transcript or "").lower()
    tokens = {c.tmdb_id: character_tokens(c.characters) for c in candidates}
    out: dict[int, NameEvidence] = {}
    for c in candidates:
        mine = tokens[c.tmdb_id]
        others = set()
        for other_id, t in tokens.items():
            if other_id != c.tmdb_id:
                others.update(t)
        heard = [tok for tok in mine if _heard(tok, lower)]
        heard.sort(key=lambda tok: lower.find(tok))
        out[c.tmdb_id] = NameEvidence(
            tmdb_id=c.tmdb_id,
            heard=[mine[t] for t in heard],
            distinctive=[mine[t] for t in heard if t not in others],
        )
    return out


def names_winner(evidence: dict[int, NameEvidence]) -> int | None:
    """The candidate the character names clearly point to, or None.

    It needs ``NAMES_MIN_DISTINCT`` distinctive names and ``NAMES_DOMINANCE``
    times as many as any other candidate.
    """
    ranked = sorted(evidence.values(), key=lambda e: len(e.distinctive), reverse=True)
    if not ranked or len(ranked[0].distinctive) < NAMES_MIN_DISTINCT:
        return None
    runner_up = len(ranked[1].distinctive) if len(ranked) > 1 else 0
    if len(ranked[0].distinctive) < NAMES_DOMINANCE * runner_up:
        return None
    return ranked[0].tmdb_id


# --------------------------------------------------------------------------- the AI

AI_RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "tmdb_id": {"type": ["integer", "null"]},
        "other_title": {"type": ["string", "null"]},
        "other_year": {"type": ["integer", "null"]},
        "confidence": {"type": "number"},
        "reason": {"type": "string"},
    },
    "required": ["tmdb_id", "confidence", "reason"],
}

AI_PROMPT_TEMPLATE = """You are checking which movie a ripped Blu-ray or DVD feature is, from its dialogue, before it is filed in a media library.

Disc evidence:
- Volume label: {volume_label}
- Feature length: {feature_min} min
- Engram's current identification: {current}

Transcribed dialogue (three clips from about 30%, 50% and 70% into the feature; speech-to-text, so names may be misspelled):
{clips}

Candidate movies from TMDB (character names from each cast):
{candidates}

How to decide:
- Character names, places and events in the dialogue are the strongest evidence. Sequels and parts of a series share characters; look for what only one of them has.
- Compare the feature's length with each runtime; extended cuts run somewhat longer than TMDB's theatrical runtime.
- If the dialogue clearly belongs to one candidate, give its tmdb_id.
- If it is clearly a movie that is not in the list, set tmdb_id to null and give its title and release year in other_title and other_year.
- If the dialogue is too short, in another language, or does not settle it, answer tmdb_id null, other_title null and a low confidence.

Respond with ONLY a JSON object:
{{"tmdb_id": <id or null>, "other_title": <title or null>, "other_year": <year or null>, "confidence": <0 to 1>, "reason": "<one short sentence>"}}"""


def _describe_candidate(i: int, c: MovieCandidate) -> str:
    runtime = f", runtime {c.runtime_min} min" if c.runtime_min else ""
    names = ", ".join(n for n in c.characters[:12] if n) or "(no cast listed)"
    return f'{i}. id={c.tmdb_id} "{c.label()}"{runtime}; characters: {names}'


def build_ai_prompt(
    *,
    volume_label: str,
    feature_seconds: int | None,
    current: MovieCandidate | None,
    current_name: str,
    clips: list[str],
    candidates: list[MovieCandidate],
) -> str:
    clip_text = "\n".join(
        f'Clip {i}: "{" ".join(c.split())[:1500]}"' for i, c in enumerate(clips, 1) if c.strip()
    )
    return AI_PROMPT_TEMPLATE.format(
        volume_label=volume_label or "(none)",
        feature_min=round((feature_seconds or 0) / 60) or "unknown",
        current=(f"{current.label()} (id={current.tmdb_id})" if current else current_name)
        or "(none)",
        clips=clip_text or "(no dialogue)",
        candidates="\n".join(_describe_candidate(i, c) for i, c in enumerate(candidates, 1)),
    )


def validate_ai_answer(raw: object, candidates: list[MovieCandidate]) -> AiOpinion | None:
    """Turn the AI's JSON into an opinion, or None ("no opinion") when unusable.

    A ``tmdb_id`` must be on the shortlist. Without one, a non-empty
    ``other_title`` with a plausible year is an off-list pick; otherwise the AI
    had no opinion.
    """
    if not isinstance(raw, dict):
        return None
    try:
        confidence = float(raw.get("confidence") or 0.0)
    except (TypeError, ValueError):
        return None
    if confidence != confidence:  # NaN
        return None
    confidence = min(max(confidence, 0.0), 1.0)
    reason = str(raw.get("reason") or "").strip()[:300]
    tmdb_id = raw.get("tmdb_id")
    if tmdb_id is not None:
        if isinstance(tmdb_id, bool):
            return None
        try:
            tmdb_id = int(tmdb_id)
        except (TypeError, ValueError):
            return None
        if not any(c.tmdb_id == tmdb_id for c in candidates):
            return None
        return AiOpinion(tmdb_id=tmdb_id, confidence=confidence, reason=reason)
    title = raw.get("other_title")
    year = raw.get("other_year")
    if not isinstance(title, str) or not title.strip():
        return None
    if isinstance(year, bool) or not isinstance(year, int) or not 1880 <= year <= 2100:
        return None
    return AiOpinion(
        tmdb_id=None,
        confidence=confidence,
        reason=reason,
        other_title=title.strip()[:200],
        other_year=year,
    )


# --------------------------------------------------------------------------- verdict


def runtime_fits(feature_seconds: int | None, candidate: MovieCandidate) -> bool | None:
    """True/False when both lengths are known (the runtime check's window), else None."""
    if not feature_seconds or not candidate.runtime_min:
        return None
    return runtime_mismatch(feature_seconds, candidate.runtime_min) is None


def _join_names(names: list[str]) -> str:
    if len(names) <= 1:
        return "".join(names)
    return ", ".join(names[:-1]) + " and " + names[-1]


def _normalize_title(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (name or "").lower()).strip()


def same_title(a: str, b: str) -> bool:
    return bool(a) and _normalize_title(a) == _normalize_title(b)


def decide(
    *,
    transcript_words: int,
    feature_seconds: int | None,
    current: MovieCandidate | None,
    current_name: str,
    candidates: list[MovieCandidate],
    evidence: dict[int, NameEvidence],
    ai: AiOpinion | None,
) -> Verdict:
    """Weigh names, the AI and runtime into agrees / disagrees / unsure.

    ``current`` is the job's identity as a shortlist entry (None when the job has
    no TMDB id; ``current_name`` is then what it would be filed as). ``ai`` must
    already point at a shortlist id (an off-list pick resolved by the caller) or
    be None.

    ``disagrees`` needs one other movie S and either
    - the character names clearly point to S, the AI does not pick someone else,
      and S's runtime does not contradict it while the current one fits; or
    - the AI is sure of S, S's runtime fits, the names do not point elsewhere,
      and the current identity is contradicted by its runtime or by S being
      named more in the dialogue.
    """
    current_label = current.label() if current else (current_name or "the current title")
    by_id = {c.tmdb_id: c for c in candidates}

    if transcript_words < MIN_TRANSCRIPT_WORDS:
        return Verdict("unsure", "Too little dialogue was heard to check the movie.")

    def is_current(cid: int | None) -> bool:
        if cid is None:
            return False
        if current is not None:
            return cid == current.tmdb_id
        c = by_id.get(cid)
        return c is not None and same_title(c.name, current_name)

    winner = names_winner(evidence)
    ai_pick = ai.tmdb_id if ai is not None and ai.tmdb_id in by_id else None
    ai_conf = ai.confidence if ai_pick is not None and ai is not None else 0.0
    current_fit = runtime_fits(feature_seconds, current) if current else None

    def heard(cid: int) -> list[str]:
        e = evidence.get(cid)
        return e.heard if e else []

    def distinctive(cid: int) -> list[str]:
        e = evidence.get(cid)
        return e.distinctive if e else []

    # Path 1: the names clearly point to another movie.
    if winner is not None and not is_current(winner):
        s = by_id[winner]
        s_fit = runtime_fits(feature_seconds, s)
        ai_elsewhere = ai_pick is not None and ai_pick != winner and ai_conf >= 0.5
        runtime_against = s_fit is False and current_fit is True
        if not ai_elsewhere and not runtime_against:
            names = _join_names(distinctive(winner)[:3])
            return Verdict(
                "disagrees",
                f"The dialogue names {names}: this looks like {s.label()}, not {current_label}.",
                suggested=s,
            )

    # Path 2: the AI is sure of another movie and the runtime backs it.
    if ai_pick is not None and not is_current(ai_pick) and ai_conf >= AI_MIN_CONFIDENCE_DISAGREE:
        s = by_id[ai_pick]
        s_fit = runtime_fits(feature_seconds, s)
        names_elsewhere = winner is not None and winner != ai_pick
        current_contradicted = current_fit is False or (
            len(heard(ai_pick)) > (len(heard(current.tmdb_id)) if current else 0)
        )
        if s_fit is True and not names_elsewhere and current_contradicted:
            minutes = round((feature_seconds or 0) / 60)
            return Verdict(
                "disagrees",
                f"Going by the dialogue and the {minutes}-minute feature, this looks like "
                f"{s.label()}, not {current_label}.",
                suggested=s,
            )

    # Agreement: the names or a sure AI support the current identity, and nothing
    # points elsewhere.
    names_for_current = winner is not None and is_current(winner)
    ai_for_current = (
        ai_pick is not None and is_current(ai_pick) and ai_conf >= AI_MIN_CONFIDENCE_AGREE
    )
    names_against = winner is not None and not is_current(winner)
    ai_against = ai_pick is not None and not is_current(ai_pick) and ai_conf >= 0.5
    if (names_for_current or ai_for_current) and not (names_against or ai_against):
        if names_for_current:
            names = _join_names(distinctive(winner)[:3])
            sentence = f"The dialogue names {names}, which fits {current_label}."
        else:
            sentence = f"The dialogue fits {current_label}."
        return Verdict("agrees", sentence)

    return Verdict("unsure", f"The dialogue did not clearly confirm or contradict {current_label}.")
