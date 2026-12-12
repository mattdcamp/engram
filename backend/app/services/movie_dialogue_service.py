"""Run the dialogue check on a ripped movie feature (``movie_dialogue_check``).

Called by ``JobManager._finalize_ripped_movie`` just before a movie is filed.
Transcribes three clips of the feature with the TV matcher's speech-to-text,
builds a shortlist of real TMDB movies (the job's identity, its stored
candidates and a search on the cleaned volume label), and weighs the
transcript against it (see ``app.core.movie_dialogue``).

Never breaks a rip: every failure (ffmpeg, ASR, TMDB, the AI, a timeout) is
logged with the job id and becomes ``unsure``. All blocking work runs in a
thread.
"""

from __future__ import annotations

import asyncio
import json
import tempfile
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from loguru import logger

from app.core.movie_dialogue import (
    AI_RESPONSE_SCHEMA,
    MAX_CANDIDATES,
    MAX_CAST,
    SAMPLE_SECONDS,
    AiOpinion,
    MovieCandidate,
    Verdict,
    build_ai_prompt,
    decide,
    excerpt,
    name_evidence,
    runtime_fits,
    same_title,
    sample_offsets,
    validate_ai_answer,
    word_count,
)
from app.core.security import sanitize_log_value

# The whole check (transcription, TMDB, the AI) gives up after this long, and
# the movie is filed as if the check were unsure.
CHECK_TIMEOUT_SECONDS = 600
# Search results kept per TMDB query.
RESULTS_PER_SEARCH = 5
_TMDB = "https://api.themoviedb.org/3"


@dataclass
class DialogueInput:
    """What the check needs from the job, read before any slow work starts."""

    job_id: int
    volume_label: str
    tmdb_id: int | None
    name: str  # the name the movie would be filed under
    year: int | None
    candidates_json: str | None
    feature_path: str
    feature_seconds: int | None
    extra_queries: list[str] = field(default_factory=list)


# ------------------------------------------------------------------- transcription


def _dialogue_matcher():
    """An ``EpisodeMatcher`` used only to transcribe, set up like the prewarm one.

    Same model arguments as live matching, so ``get_cached_model`` shares the
    loaded Whisper model and transcripts land in the same persistent cache. Its
    own temp folder keeps a timed-out check's wav out of the shared chunk cache.
    """
    from app.matcher.episode_identification import EpisodeMatcher
    from app.services.config_service import get_config_sync

    config = get_config_sync()
    if config and config.subtitles_cache_path:
        cache_dir = Path(config.subtitles_cache_path).expanduser()
    else:
        cache_dir = Path.home() / ".engram" / "cache"
    matcher = EpisodeMatcher(
        cache_dir=cache_dir,
        show_name="__dialogue_check__",
        requested_workers=(config.max_concurrent_matches if config else 1),
    )
    matcher.temp_dir = Path(tempfile.gettempdir()) / "whisper_chunks_dialogue"
    matcher.temp_dir.mkdir(exist_ok=True)
    return matcher


def transcribe_samples(
    video_path: str, offsets: list[int], seconds: int = SAMPLE_SECONDS
) -> list[str]:
    """Transcribe ``seconds`` of audio at each offset. Blocking; run it in a thread.

    A clip that fails is logged and left empty. A file with no audio stream
    gives no clips at all.
    """
    from app.matcher.asr_models import get_cached_model
    from app.matcher.episode_identification import NoAudioStreamError

    matcher = _dialogue_matcher()
    model = get_cached_model(matcher._model_config())
    file_key = matcher.transcript_file_key(video_path)
    model_key = matcher._model_key_for(model)
    clips: list[str] = []
    for offset in offsets:
        temp_files: list[str] = []
        try:
            clips.append(
                matcher.transcribe_chunk_cached(
                    video_path,
                    offset,
                    seconds,
                    model,
                    file_key=file_key,
                    model_key=model_key,
                    temp_files=temp_files,
                )
            )
        except NoAudioStreamError:
            logger.info(f"Dialogue check: {video_path} has no audio to transcribe")
            return []
        except Exception as e:  # noqa: BLE001 — one bad clip leaves the others
            logger.warning(f"Dialogue check: clip at {offset}s of {video_path} failed: {e}")
            clips.append("")
        finally:
            for p in temp_files:
                try:
                    Path(p).unlink(missing_ok=True)
                except OSError:
                    pass
            if temp_files:
                matcher.audio_chunks.pop((matcher._source_key(video_path), offset, seconds), None)
    return clips


# ---------------------------------------------------------------------------- TMDB


def _get(url: str, api_key: str, params: dict | None = None) -> dict | None:
    from app.matcher.tmdb_client import _tmdb_get_json

    return _tmdb_get_json(url, api_key, params)


def fetch_candidate(tmdb_id: int, api_key: str, source: str) -> MovieCandidate | None:
    """A movie's title, year, runtime and cast characters from TMDB, or None.

    One request (``append_to_response=credits``), cached like the other movie
    lookups since a released movie's cast does not change.
    """
    from app.matcher import tmdb_persistent_cache

    key = f"movie_dialogue:{int(tmdb_id)}"
    data = tmdb_persistent_cache.get(key)
    if data is None:
        raw = _get(f"{_TMDB}/movie/{int(tmdb_id)}", api_key, {"append_to_response": "credits"})
        if not raw or not raw.get("title"):
            return None
        cast = sorted(
            (raw.get("credits") or {}).get("cast") or [], key=lambda c: c.get("order", 999)
        )
        data = {
            "name": raw.get("title") or "",
            "year": (raw.get("release_date") or "")[:4],
            "runtime_min": int(raw.get("runtime") or 0) or None,
            "characters": [str(c.get("character") or "") for c in cast[:MAX_CAST]],
        }
        tmdb_persistent_cache.put(key, data, tmdb_persistent_cache.TTL_MOVIE)
    return MovieCandidate(
        tmdb_id=int(tmdb_id),
        name=data.get("name") or "",
        year=data.get("year") or "",
        runtime_min=data.get("runtime_min"),
        characters=list(data.get("characters") or []),
        source=source,
    )


def search_movies(query: str, api_key: str, year: int | None = None) -> list[tuple[int, str, str]]:
    """(tmdb_id, title, year) of the top TMDB movie results for ``query``."""
    params: dict = {"query": query}
    if year:
        params["year"] = year
    data = _get(f"{_TMDB}/search/movie", api_key, params) or {}
    out = []
    for item in (data.get("results") or [])[:RESULTS_PER_SEARCH]:
        try:
            out.append(
                (int(item["id"]), item.get("title") or "", (item.get("release_date") or "")[:4])
            )
        except (KeyError, TypeError, ValueError):
            continue
    return out


def _stored_ids(candidates_json: str | None) -> list[int]:
    try:
        stored = json.loads(candidates_json) if candidates_json else []
    except (TypeError, ValueError):
        return []
    ids = []
    for c in stored if isinstance(stored, list) else []:
        try:
            ids.append(int(c["tmdb_id"]))
        except (KeyError, TypeError, ValueError):
            continue
    return ids


def build_shortlist(inp: DialogueInput, queries: list[str], api_key: str) -> list[MovieCandidate]:
    """The job's identity, its stored candidates, then search hits. Blocking."""
    ordered: list[tuple[int, str]] = []
    if inp.tmdb_id:
        ordered.append((int(inp.tmdb_id), "current"))
    ordered += [(i, "stored") for i in _stored_ids(inp.candidates_json)]
    for q in queries:
        ordered += [(i, "search") for i, _, _ in search_movies(q, api_key)]
    seen: set[int] = set()
    out: list[MovieCandidate] = []
    for tmdb_id, source in ordered:
        if tmdb_id in seen or len(out) >= MAX_CANDIDATES:
            continue
        seen.add(tmdb_id)
        c = fetch_candidate(tmdb_id, api_key, source)
        if c is not None and c.name:
            out.append(c)
    return out


def resolve_other(title: str, year: int, api_key: str) -> MovieCandidate | None:
    """The real TMDB movie an off-list AI pick names, or None.

    The title must match (ignoring case and punctuation) and the year be within
    one of TMDB's release year.
    """
    for tmdb_id, name, found_year in search_movies(title, api_key):
        if not same_title(name, title):
            continue
        try:
            if abs(int(found_year) - year) > 1:
                continue
        except ValueError:
            continue
        return fetch_candidate(tmdb_id, api_key, "ai")
    return None


# ---------------------------------------------------------------------------- AI


async def _ask_ai(config, prompt: str, candidates: list[MovieCandidate]) -> AiOpinion | None:
    from app.core.ai_client import LOCAL_COMPLETION_MAX_TOKENS, LOCAL_PROVIDERS, complete_json
    from app.matcher.llm_episode_matcher import REMOTE_MAX_TOKENS, REMOTE_TIMEOUT_SECONDS

    is_local = config.ai_provider in LOCAL_PROVIDERS
    raw = await complete_json(
        prompt=prompt,
        schema=AI_RESPONSE_SCHEMA,
        provider=config.ai_provider,
        api_key=config.ai_api_key,
        model=getattr(config, "ai_model", "") or None,
        max_tokens=LOCAL_COMPLETION_MAX_TOKENS if is_local else REMOTE_MAX_TOKENS,
        base_url=getattr(config, "ai_local_base_url", "") or "",
        timeout=None if is_local else REMOTE_TIMEOUT_SECONDS,
    )
    return validate_ai_answer(raw, candidates)


# --------------------------------------------------------------------------- check


def _payload(
    verdict: Verdict,
    *,
    current: MovieCandidate | None,
    inp: DialogueInput,
    candidates: list[MovieCandidate],
    evidence: dict,
    ai: AiOpinion | None,
    ai_status: str,
    clips: list[str],
    words: int,
) -> dict:
    return {
        "verdict": verdict.verdict,
        "sentence": verdict.sentence,
        "current": current.brief()
        if current
        else {"tmdb_id": inp.tmdb_id, "name": inp.name, "year": inp.year},
        "suggested": verdict.suggested.brief() if verdict.suggested else None,
        "candidates": [
            {
                **c.brief(),
                "runtime_min": c.runtime_min,
                "source": c.source,
                "runtime_fits": runtime_fits(inp.feature_seconds, c),
                "names_heard": evidence[c.tmdb_id].heard if c.tmdb_id in evidence else [],
                "distinctive_names": evidence[c.tmdb_id].distinctive
                if c.tmdb_id in evidence
                else [],
            }
            for c in candidates
        ],
        "ai": (
            {
                "status": ai_status,
                "tmdb_id": ai.tmdb_id,
                "confidence": ai.confidence,
                "reason": ai.reason,
                "other_title": ai.other_title,
                "other_year": ai.other_year,
            }
            if ai is not None
            else {"status": ai_status}
        ),
        "feature_seconds": inp.feature_seconds,
        "words": words,
        "excerpt": excerpt(clips),
        "checked_at": datetime.now(UTC).isoformat(),
    }


def _unsure(inp: DialogueInput, sentence: str, **extra) -> dict:
    return {
        "verdict": "unsure",
        "sentence": sentence,
        "current": {"tmdb_id": inp.tmdb_id, "name": inp.name, "year": inp.year},
        "suggested": None,
        "candidates": [],
        "ai": {"status": "not_asked"},
        "feature_seconds": inp.feature_seconds,
        "words": 0,
        "excerpt": "",
        "checked_at": datetime.now(UTC).isoformat(),
        **extra,
    }


async def _check(inp: DialogueInput, config) -> dict:
    from app.core.ai_client import ai_is_configured
    from app.services.ai_identity_service import label_queries

    safe_job = sanitize_log_value(inp.job_id)
    offsets = sample_offsets(inp.feature_seconds)
    if not offsets:
        return _unsure(inp, "The feature is too short to check its dialogue.")

    clips = await asyncio.to_thread(transcribe_samples, inp.feature_path, offsets)
    transcript = "\n".join(clips)
    words = word_count(transcript)
    logger.info(f"Job {safe_job}: dialogue check heard {words} words in {len(clips)} clip(s)")

    queries: list[str] = []
    for q in [*label_queries(inp.volume_label), *inp.extra_queries]:
        if q and q not in queries:
            queries.append(q)
    candidates = await asyncio.to_thread(build_shortlist, inp, queries, config.tmdb_api_key)
    current = next((c for c in candidates if inp.tmdb_id and c.tmdb_id == int(inp.tmdb_id)), None)

    ai: AiOpinion | None = None
    ai_status = "not_configured"
    if words and candidates and ai_is_configured(config.ai_provider, config.ai_api_key):
        ai_status = "no_opinion"
        try:
            prompt = build_ai_prompt(
                volume_label=inp.volume_label,
                feature_seconds=inp.feature_seconds,
                current=current,
                current_name=inp.name,
                clips=clips,
                candidates=candidates,
            )
            ai = await _ask_ai(config, prompt, candidates)
            if ai is not None and ai.tmdb_id is None:
                # An off-list pick counts only as a real TMDB movie.
                other = await asyncio.to_thread(
                    resolve_other, ai.other_title or "", ai.other_year or 0, config.tmdb_api_key
                )
                if other is None:
                    logger.info(
                        f"Job {safe_job}: dialogue check AI named "
                        f"'{sanitize_log_value(ai.other_title)}' ({ai.other_year}), "
                        f"not found on TMDB; ignored"
                    )
                    ai_status = "unresolved"
                    ai = None
                else:
                    if all(c.tmdb_id != other.tmdb_id for c in candidates):
                        candidates.append(other)
                    ai.tmdb_id = other.tmdb_id
            if ai is not None:
                ai_status = "answered"
        except Exception as e:  # noqa: BLE001 — a failed AI is "no opinion"
            logger.warning(f"Job {safe_job}: dialogue check AI call failed: {e}")
            ai = None
            ai_status = "failed"

    evidence = name_evidence(transcript, candidates)
    verdict = decide(
        transcript_words=words,
        feature_seconds=inp.feature_seconds,
        current=current,
        current_name=inp.name,
        candidates=candidates,
        evidence=evidence,
        ai=ai,
    )
    return _payload(
        verdict,
        current=current,
        inp=inp,
        candidates=candidates,
        evidence=evidence,
        ai=ai,
        ai_status=ai_status,
        clips=clips,
        words=words,
    )


async def check_movie_dialogue(inp: DialogueInput, config) -> dict:
    """Run the check and return the payload stored as ``dialogue_check_json``.

    Always returns a payload; any failure or timeout is an ``unsure`` one.
    """
    safe_job = sanitize_log_value(inp.job_id)
    if not config.tmdb_api_key:
        return _unsure(inp, "No TMDB key is set, so the dialogue could not be checked.")
    try:
        result = await asyncio.wait_for(_check(inp, config), timeout=CHECK_TIMEOUT_SECONDS)
    except TimeoutError:
        logger.warning(
            f"Job {safe_job}: dialogue check timed out after {CHECK_TIMEOUT_SECONDS}s; "
            f"filing as usual"
        )
        return _unsure(inp, "The dialogue check took too long.", error="timeout")
    except Exception as e:  # noqa: BLE001 — never break or hold a rip on a failed check
        logger.warning(f"Job {safe_job}: dialogue check failed: {e}", exc_info=True)
        return _unsure(inp, "The dialogue check failed.", error=type(e).__name__)
    logger.info(f"Job {safe_job}: dialogue check {result['verdict']}: {result['sentence']}")
    return result
