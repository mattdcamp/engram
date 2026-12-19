"""LLM-based episode identification fallback.

When Engram's primary audio-fingerprint matcher returns a low-confidence
match, this module fetches the candidate season's TMDB synopses, sends
them along with the ripped episode's cleaned Whisper transcript to the
configured AI provider, and returns the LLM's suggested episode.

Always treats the result as a *suggestion* — the caller must route it
through the review queue, never auto-organize.
"""

import copy
import logging
import random
import re
import statistics
from dataclasses import dataclass

from app.core.ai_client import (
    DEFAULT_MODELS,
    LOCAL_COMPLETION_MAX_TOKENS,
    LOCAL_PROVIDERS,
    complete_json,
)
from app.core.disc_episodes import current_disc_episodes
from app.core.episode_namespace import season_episodes
from app.core.security import sanitize_log_value
from app.matcher.episode_identification import _clean_subtitle_text

logger = logging.getLogger(__name__)

MIN_TRANSCRIPT_CHARS = 500  # silent/corrupt audio yields too little signal for synopsis matching

# Hosted models that think before answering (Claude Opus 5.5 always does) count
# that reasoning against max_tokens, so a 512 cap could cut the JSON off and
# come back as a truncated response. The cap is a ceiling, not a charge.
REMOTE_MAX_TOKENS = 4096
# More output takes longer than the client's 30 s default for hosted providers.
REMOTE_TIMEOUT_SECONDS = 90.0

# Evidence quotes shorter than this are too generic to tie a file to an episode.
MIN_EVIDENCE_WORDS = 3
# A pick none of whose quotes can be found in the transcript keeps at most this.
UNVERIFIED_CONFIDENCE_CAP = 0.5

# With the ai_auto_accept setting, a pick at least this confident, backed by a
# quote found in the transcript, and with a runner-up no higher than the second
# figure is accepted without review.
AUTO_ACCEPT_MIN_CONFIDENCE = 0.9
AUTO_ACCEPT_MAX_RUNNER_UP = 0.1

# A file at least this many times the season's usual episode length may hold
# more than one episode (a double-length episode, a two-parter joined into one
# file), so the model is told its length and may answer with a run of episodes.
LONG_FILE_RATIO = 1.6
# However long the file, a run is never offered beyond this many episodes.
MAX_COMBINED_EPISODES = 6

LONG_FILE_NOTE = """
This file runs {file_minutes} minutes; an episode of this season usually runs about {episode_minutes}. It may hold up to {max_count} consecutive episodes back to back (a double-length episode, or a two-part story joined into one file). If the transcript covers the events of more than one consecutive episode, set "episode" to the first of them and add "through_episode": <int>, the last of them. If it holds a single episode, leave "through_episode" out.
"""
LONG_FILE_EVIDENCE_NOTE = (
    'When you set "through_episode", quote at least one line from each episode the file holds.\n'
)


@dataclass
class RunnerUp:
    """Second-best episode guess from the LLM. Typed (not a bare dict) so the
    field names stay locked between the JSON schema and the Python object."""

    episode: int
    confidence: float


@dataclass
class Evidence:
    """A transcript line the model cited, and whether it is really there."""

    quote: str
    episode: int
    verified: bool


PROMPT_TEMPLATE = """You are identifying which episode of "{show_name}" Season {season} this is, given the episode's full dialogue transcript.

Candidate episodes (within this season):
{candidates_block}

Episode transcript (cleaned, lowercase):
\"\"\"
{transcript}
\"\"\"

Rules:
- Weight plot-specific events (named characters, unique locations, distinctive plot beats) over generic dialogue, action sounds, or recurring phrases.
- If the transcript does NOT match any candidate (e.g. wrong show/season), respond with `confidence: 0`.
- `runner_up` is your second-best guess; null if no plausible alternative.

Respond with ONLY a JSON object in this exact format:
{{"episode": <int>, "confidence": <float 0..1>, "reasoning": "<one sentence>", "runner_up": {{"episode": <int>, "confidence": <float>}} or null}}
"""

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "episode": {"type": "integer"},
        "confidence": {"type": "number"},
        "reasoning": {"type": "string"},
        "runner_up": {
            "type": ["object", "null"],
            "properties": {
                "episode": {"type": "integer"},
                "confidence": {"type": "number"},
            },
        },
    },
    "required": ["episode", "confidence"],
}

# Used when the ai_match_evidence setting is on. The model must quote the
# transcript and compare its top two before it names an episode, may answer
# null when unsure, and sees the candidates in shuffled order, so a second run
# is a fresh look rather than a replay of the first.
EVIDENCE_PROMPT_TEMPLATE = """You are identifying which episode of "{show_name}" Season {season} a video file is, from its dialogue transcript.

Candidate episodes (in no particular order):
{candidates_block}

Transcript (speech recognition, cleaned and lowercased; expect some misheard words):
\"\"\"
{transcript}
\"\"\"

Work in this order:
1. Find two to four short lines (3 to 15 words each) in the transcript that tie it to events in the synopses: named characters, places, or plot beats that belong to one episode. Copy each line exactly as it appears in the transcript and give the episode it points to.
2. Compare your two strongest candidates and say what separates them.
3. Then choose. If the lines do not clearly favour one episode, set "episode" to null instead of guessing. If the transcript is not from this show and season, set "episode" to null and "confidence" to 0.

Respond with ONLY a JSON object in this exact format, keys in this order:
{{"evidence": [{{"quote": "<exact transcript text>", "episode": <int>}}], "reasoning": "<one sentence: what makes the pick the match and rules out the runner-up>", "episode": <int or null>, "confidence": <float 0..1>, "runner_up": {{"episode": <int>, "confidence": <float>}} or null}}
"""

EVIDENCE_RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "evidence": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "quote": {"type": "string"},
                    "episode": {"type": "integer"},
                },
                "required": ["quote", "episode"],
            },
        },
        "reasoning": {"type": "string"},
        "episode": {"type": ["integer", "null"]},
        "confidence": {"type": "number"},
        "runner_up": {
            "type": ["object", "null"],
            "properties": {
                "episode": {"type": "integer"},
                "confidence": {"type": "number"},
            },
        },
    },
    "required": ["evidence", "episode", "confidence"],
}


@dataclass
class LLMEpisodeMatch:
    episode: int
    confidence: float
    reasoning: str
    runner_up: RunnerUp | None
    model: str
    # None outside evidence mode (the ai_match_evidence setting); in it, the
    # checked quotes, possibly none.
    evidence: list[Evidence] | None = None
    # For a file that holds several consecutive episodes: the last of them
    # (``episode`` is the first). None for the usual one-episode file.
    through_episode: int | None = None


def suggestion_to_dict(suggestion: LLMEpisodeMatch) -> dict:
    """The ``match_details.llm_suggestion`` shape the Review UI reads."""
    data: dict = {
        "episode": suggestion.episode,
        "confidence": suggestion.confidence,
        "reasoning": suggestion.reasoning,
        "runner_up": (
            {
                "episode": suggestion.runner_up.episode,
                "confidence": suggestion.runner_up.confidence,
            }
            if suggestion.runner_up is not None
            else None
        ),
        "model": suggestion.model,
    }
    evidence = getattr(suggestion, "evidence", None)
    if evidence is not None:
        data["evidence"] = [
            {"quote": e.quote, "episode": e.episode, "verified": e.verified} for e in evidence
        ]
    through = getattr(suggestion, "through_episode", None)
    if through is not None:
        data["through_episode"] = through
    return data


def suggested_episodes(suggestion: object) -> list[int] | None:
    """The episodes a stored ``llm_suggestion`` names, in order, or None without a pick.

    One number for the usual suggestion; the whole run ("episode" through
    "through_episode") for a file the model said holds several.
    """
    if not isinstance(suggestion, dict):
        return None
    episode = suggestion.get("episode")
    if isinstance(episode, bool) or not isinstance(episode, int):
        return None
    through = suggestion.get("through_episode")
    if isinstance(through, bool) or not isinstance(through, int) or through <= episode:
        return [episode]
    if through - episode + 1 > MAX_COMBINED_EPISODES:
        return [episode]
    return list(range(episode, through + 1))


def auto_accept_episode(suggestion: object) -> int | None:
    """The episode to accept without review from a stored ``llm_suggestion``, or None.

    Only an evidence-mode suggestion qualifies: confidence of at least
    AUTO_ACCEPT_MIN_CONFIDENCE, at least one quote for the pick that was found in
    the transcript, and no runner-up above AUTO_ACCEPT_MAX_RUNNER_UP.
    """
    if not isinstance(suggestion, dict):
        return None
    episode = suggestion.get("episode")
    confidence = suggestion.get("confidence")
    if isinstance(episode, bool) or not isinstance(episode, int):
        return None
    if suggestion.get("through_episode") is not None:
        # A file holding several episodes is always a person's call, as it is
        # when the dialogue match finds one.
        return None
    if isinstance(confidence, bool) or not isinstance(confidence, int | float):
        return None
    if not AUTO_ACCEPT_MIN_CONFIDENCE <= confidence <= 1:
        return None
    evidence = suggestion.get("evidence")
    if not isinstance(evidence, list) or not any(
        isinstance(e, dict) and e.get("verified") is True and e.get("episode") == episode
        for e in evidence
    ):
        return None
    runner_up = suggestion.get("runner_up")
    if isinstance(runner_up, dict):
        ru_conf = runner_up.get("confidence")
        if not isinstance(ru_conf, int | float) or isinstance(ru_conf, bool):
            return None
        if ru_conf > AUTO_ACCEPT_MAX_RUNNER_UP:
            return None
    elif runner_up is not None:
        return None
    return episode


def _normalize_for_quote(text: str) -> str:
    return " ".join(re.sub(r"[^a-z0-9']+", " ", text.lower()).split())


def _check_evidence(raw: object, transcript: str, episode_numbers: set[int]) -> list[Evidence]:
    """Keep the well-formed quotes and mark which ones the transcript contains.

    Matching ignores case, punctuation and spacing, since the model may tidy
    those, but not wording: a quote the model made up or paraphrased fails.
    """
    if not isinstance(raw, list):
        return []
    haystack = _normalize_for_quote(transcript)
    checked: list[Evidence] = []
    for item in raw[:6]:
        if not isinstance(item, dict):
            continue
        quote = item.get("quote")
        episode = item.get("episode")
        if not isinstance(quote, str) or not quote.strip():
            continue
        if isinstance(episode, bool) or not isinstance(episode, int | float):
            continue
        if episode not in episode_numbers:
            continue
        needle = _normalize_for_quote(quote)
        verified = len(needle.split()) >= MIN_EVIDENCE_WORDS and needle in haystack
        checked.append(Evidence(quote=quote.strip()[:300], episode=int(episode), verified=verified))
    return checked


def _valid_candidate(raw: object, episode_numbers: set[int]) -> bool:
    """Validate provider output even when structured generation is unavailable."""
    if not isinstance(raw, dict):
        return False
    episode = raw.get("episode")
    confidence = raw.get("confidence")
    # Check exact roster membership before converting. JSON Schema considers
    # 1 and 1.0 the same integer; booleans and fractional values must not round
    # into a valid episode (https://json-schema.org/understanding-json-schema/reference/numeric).
    return (
        isinstance(episode, int | float)
        and not isinstance(episode, bool)
        and episode in episode_numbers
        and isinstance(confidence, int | float)
        and not isinstance(confidence, bool)
        # This also rejects NaN and infinities without coercing strings or bools.
        and 0 <= confidence <= 1
    )


def _usual_episode_minutes(episodes: list[dict]) -> float | None:
    """The season's usual episode length from the roster's runtimes, or None."""
    runtimes = []
    for ep in episodes:
        runtime = ep.get("runtime")
        if isinstance(runtime, int | float) and not isinstance(runtime, bool) and runtime > 0:
            runtimes.append(float(runtime))
    return statistics.median(runtimes) if runtimes else None


def _combined_episode_limit(
    file_duration_seconds: float | None, episodes: list[dict]
) -> tuple[int, int, int] | None:
    """``(file minutes, usual episode minutes, most episodes the file can hold)``.

    None when the file's length or the season's usual episode length is unknown,
    or the file is not long enough to hold more than one episode.
    """
    if not file_duration_seconds or file_duration_seconds <= 0:
        return None
    usual = _usual_episode_minutes(episodes)
    if not usual:
        return None
    ratio = (file_duration_seconds / 60) / usual
    if ratio < LONG_FILE_RATIO:
        return None
    limit = min(MAX_COMBINED_EPISODES, max(2, int(ratio + 0.5)))
    return round(file_duration_seconds / 60), round(usual), limit


def _valid_through_episode(
    raw: object, episode: int, episode_numbers: set[int], limit: int
) -> int | None:
    """The model's "through_episode" when it names a real run from ``episode``.

    Every episode of the run must be on the roster, and the run no longer than
    the file can hold; anything else is dropped, leaving the one-episode pick.
    """
    if isinstance(raw, bool) or not isinstance(raw, int | float) or raw != int(raw):
        return None
    through = int(raw)
    if through <= episode or through - episode + 1 > limit:
        return None
    if any(n not in episode_numbers for n in range(episode, through + 1)):
        return None
    return through


async def match_episode_via_llm(
    *,
    transcript: str,
    show_name: str,
    season: int,
    tmdb_show_id: str,
    ai_provider: str,
    ai_api_key: str,
    tmdb_api_key: str,
    ai_model: str | None = None,
    ai_local_base_url: str = "",
    raise_on_error: bool = False,
    evidence_mode: bool = False,
    file_duration_seconds: float | None = None,
) -> LLMEpisodeMatch | None:
    """Run LLM episode matching. Returns None on no-confident-match or empty response.

    ``ai_model`` is the user's optional override (AppConfig.ai_model); None means
    the provider default. The returned match records the requested model;
    the shared client logs any local-server model substitution separately.

    ``ai_local_base_url`` is the user's local-server endpoint
    (AppConfig.ai_local_base_url). It applies only to the local providers; blank
    means the slug's default port.

    When ``raise_on_error`` is True, a provider/transport failure raises
    ``AIProviderError`` (instead of being swallowed to None by ``complete_json``)
    so callers can distinguish a provider outage from "no confident match".

    ``evidence_mode`` (the ai_match_evidence setting) asks for quoted transcript
    lines before the pick, lets the model answer "unsure" (returned as None),
    shuffles the candidate order, and caps the confidence of a pick none of
    whose quotes are in the transcript.

    ``file_duration_seconds`` is the ripped file's length. A file much longer
    than the season's usual episode may hold several (a double-length episode);
    the model is then told its length and may answer with a run of consecutive
    episodes (``through_episode`` on the result). In evidence mode a run is kept
    only when a quote found in the transcript points past its first episode.
    """
    cleaned = _clean_subtitle_text(transcript)
    safe_show = sanitize_log_value(show_name)
    safe_season = sanitize_log_value(season)
    if len(cleaned) < MIN_TRANSCRIPT_CHARS:
        logger.info(
            "LLM matcher: transcript too short (%d chars) for %s S%s",
            len(cleaned),
            safe_show,
            safe_season,
        )
        return None

    # The roster in the bound namespace, so the episode number the LLM picks is
    # in the job's own numbering (TheTVDB for a tvdb job).
    episodes = season_episodes(tmdb_show_id, season, tmdb_api_key)
    disc_episodes = current_disc_episodes()
    if disc_episodes:
        # The episodes printed on the disc: the model can't pick one it isn't offered.
        episodes = [ep for ep in episodes if ep.get("episode_number") in disc_episodes]
    if not episodes:
        logger.warning(
            "LLM matcher: no episode synopses for show_id=%s season=%s",
            sanitize_log_value(tmdb_show_id),
            safe_season,
        )
        return None

    listed = random.sample(episodes, len(episodes)) if evidence_mode else episodes
    candidates_block = "\n".join(
        f'- Episode {ep["episode_number"]}: "{ep.get("name", "")}" — {ep.get("overview", "") or "(no synopsis)"}'
        for ep in listed
    )
    template = EVIDENCE_PROMPT_TEMPLATE if evidence_mode else PROMPT_TEMPLATE
    is_local = ai_provider in LOCAL_PROVIDERS
    prompt = template.format(
        show_name=show_name,
        season=season,
        candidates_block=candidates_block,
        transcript=cleaned,
    )
    schema = EVIDENCE_RESPONSE_SCHEMA if evidence_mode else RESPONSE_SCHEMA
    # Only a long file is asked about a run of episodes, so the usual
    # one-episode file gets the same prompt and schema as before.
    long_file = _combined_episode_limit(file_duration_seconds, episodes)
    if long_file:
        file_minutes, episode_minutes, max_count = long_file
        prompt += LONG_FILE_NOTE.format(
            file_minutes=file_minutes, episode_minutes=episode_minutes, max_count=max_count
        )
        if evidence_mode:
            prompt += LONG_FILE_EVIDENCE_NOTE
        schema = copy.deepcopy(schema)
        schema["properties"]["through_episode"] = {"type": ["integer", "null"]}

    raw = await complete_json(
        prompt=prompt,
        schema=schema,
        provider=ai_provider,
        api_key=ai_api_key,
        model=ai_model or None,
        # Reasoning models, local or hosted, spend output tokens thinking before the JSON.
        max_tokens=LOCAL_COMPLETION_MAX_TOKENS if is_local else REMOTE_MAX_TOKENS,
        base_url=ai_local_base_url,
        raise_on_error=raise_on_error,
        timeout=None if is_local else REMOTE_TIMEOUT_SECONDS,
    )
    if not raw:
        return None

    if evidence_mode and isinstance(raw, dict) and raw.get("episode") is None:
        logger.info(
            "LLM matcher: model was unsure for %s S%s",
            safe_show,
            safe_season,
        )
        return None

    # A roster can have gaps, so numeric bounds alone cannot validate an episode.
    episode_numbers = {ep["episode_number"] for ep in episodes}
    if not _valid_candidate(raw, episode_numbers):
        logger.warning("LLM matcher: response has an invalid episode or confidence")
        return None
    episode = int(raw["episode"])
    confidence = float(raw["confidence"])

    if confidence <= 0.0:
        logger.info(
            "LLM matcher: confidence==0 (wrong show/season signal) for %s S%s",
            safe_show,
            safe_season,
        )
        return None

    through: int | None = None
    if long_file:
        through = _valid_through_episode(
            raw.get("through_episode"), episode, episode_numbers, long_file[2]
        )

    evidence: list[Evidence] | None = None
    if evidence_mode:
        evidence = _check_evidence(raw.get("evidence"), cleaned, episode_numbers)
        if through is not None and not any(
            e.verified and episode < e.episode <= through for e in evidence
        ):
            logger.info(
                "LLM matcher: no quote past E%s found in the transcript; "
                "keeping the one-episode pick instead of E%s through E%s",
                episode,
                episode,
                through,
            )
            through = None
    covered = set(range(episode, (through or episode) + 1))

    runner_up_raw = raw.get("runner_up")
    runner_up: RunnerUp | None = None
    # A bad alternative must not discard a valid primary suggestion. The primary
    # episode itself (or one the file also holds) is not an alternative, even
    # when its confidence is valid.
    if _valid_candidate(runner_up_raw, episode_numbers) and runner_up_raw["episode"] not in covered:
        runner_up = RunnerUp(
            episode=int(runner_up_raw["episode"]),
            confidence=float(runner_up_raw["confidence"]),
        )

    if evidence is not None:
        if not any(e.verified and e.episode == episode for e in evidence):
            logger.info(
                "LLM matcher: no quote for E%s found in the transcript; capping confidence",
                episode,
            )
            confidence = min(confidence, UNVERIFIED_CONFIDENCE_CAP)

    return LLMEpisodeMatch(
        episode=episode,
        confidence=confidence,
        reasoning=str(raw.get("reasoning") or ""),
        runner_up=runner_up,
        model=ai_model or DEFAULT_MODELS.get(ai_provider, "unknown"),
        evidence=evidence,
        through_episode=through,
    )
