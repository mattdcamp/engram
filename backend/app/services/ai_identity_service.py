"""Run the AI identity check for a disc Engram is unsure about.

With ``ai_identity_suggestions`` on, a job that stops for an identity reason
(an identify-time review, a rip-first "Confirm title" prompt, or a movie held
by the runtime check) gets an AI suggestion in the background: Engram gathers
TMDB candidates from several searches, asks the configured AI provider to pick
one (see ``app.core.ai_identity``), and stores the pick on the job as
``ai_identity_json`` for the review page's **Use suggestion** button. With
``ai_auto_accept`` also on, a sure pick that agrees with the disc's hard
evidence is applied through the normal re-identify path.

Never blocks identification: it runs as its own task, and any failure only
means no suggestion.
"""

from __future__ import annotations

import asyncio
import json
import re

from loguru import logger
from sqlmodel import select

from app.api.websocket import manager as ws_manager
from app.core.ai_identity import (
    MAX_CANDIDATES,
    RESPONSE_SCHEMA,
    Candidate,
    DiscEvidence,
    auto_accept_blocker,
    build_prompt,
    track_base_names,
    validate_answer,
)
from app.core.log_context import with_job_log_context
from app.core.security import sanitize_log_value
from app.database import async_session
from app.models.disc_job import DiscJob, DiscTitle, JobState

# Searches per identity check, and results kept from each TMDB endpoint.
MAX_QUERIES = 4
RESULTS_PER_SEARCH = 5

_tasks: dict[int, asyncio.Task] = {}


def schedule_ai_identity(job_id: int, why: str) -> None:
    """Start the AI identity check for a job in the background, once at a time.

    Safe to call whatever the settings say: the task itself checks them.
    """
    running = _tasks.get(job_id)
    if running is not None and not running.done():
        return
    try:
        task = asyncio.create_task(with_job_log_context(job_id, suggest_identity(job_id, why)))
    except RuntimeError:  # no running loop (sync caller in a test)
        return
    _tasks[job_id] = task

    def _done(t: asyncio.Task) -> None:
        if _tasks.get(job_id) is t:
            _tasks.pop(job_id, None)

    task.add_done_callback(_done)


def label_queries(volume_label: str) -> list[str]:
    """TMDB search strings derived from a volume label.

    "Harry Potter_DeathlyHallowsP1" gives "Harry Potter Deathly Hallows Part 1":
    underscores become spaces, camel case is split, a part marker (P1, PT1,
    PART1) is spelled out, and season/disc markers are dropped.
    """
    if not volume_label:
        return []
    s = volume_label.replace("_", " ").replace(".", " ")
    s = re.sub(r"(?<=[a-z])(?=[A-Z0-9])", " ", s)
    s = re.sub(r"\b(?:P|PT|PART)\s*(\d+)\b", r"Part \1", s, flags=re.IGNORECASE)
    s = re.sub(r"\bS\d+\s*D\d+\b|\b(?:DISC|DISK|D)\s*\d+\b", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", s).strip()
    return [s] if s else []


def _search(query: str, api_key: str) -> list[Candidate]:
    import requests

    from app.core.tmdb_classifier import _build_auth

    headers, base_params = _build_auth(api_key)
    found: list[Candidate] = []
    for endpoint, kind in (
        ("https://api.themoviedb.org/3/search/movie", "movie"),
        ("https://api.themoviedb.org/3/search/tv", "tv"),
    ):
        try:
            resp = requests.get(
                endpoint, headers=headers, params={**base_params, "query": query}, timeout=10
            )
            if resp.status_code != 200:
                continue
            for item in resp.json().get("results", [])[:RESULTS_PER_SEARCH]:
                date = item.get("release_date") or item.get("first_air_date") or ""
                found.append(
                    Candidate(
                        content_type=kind,
                        tmdb_id=int(item["id"]),
                        name=item.get("title") or item.get("name") or "",
                        year=date[:4],
                    )
                )
        except (requests.RequestException, ValueError, KeyError, TypeError):
            continue
    return found


def _by_id(content_type: str, tmdb_id: int) -> Candidate | None:
    from app.matcher.tmdb_client import fetch_movie_details, fetch_show_details

    details = (
        fetch_movie_details(tmdb_id) if content_type == "movie" else fetch_show_details(tmdb_id)
    )
    if not details:
        return None
    date = details.get("release_date") or details.get("first_air_date") or ""
    return Candidate(
        content_type=content_type,
        tmdb_id=tmdb_id,
        name=details.get("title") or details.get("name") or "",
        year=date[:4],
    )


def _enrich(c: Candidate, api_key: str) -> None:
    from app.matcher.tmdb_client import fetch_movie_runtime, fetch_show_details

    try:
        if c.content_type == "movie":
            c.runtime_min = fetch_movie_runtime(str(c.tmdb_id), api_key)
        else:
            details = fetch_show_details(c.tmdb_id) or {}
            seasons = details.get("number_of_seasons")
            c.season_count = int(seasons) if seasons is not None else None
    except Exception as e:  # noqa: BLE001 — best-effort; the AI copes without it
        logger.debug(f"TMDB details for {c.content_type} {c.tmdb_id} failed: {e}")


def gather_candidates(
    queries: list[str], current: tuple[str, int] | None, api_key: str
) -> list[Candidate]:
    """TMDB candidates from several searches, plus the current guess, enriched.

    Blocking (TMDB over HTTP); run it in a thread.
    """
    seen: set[tuple[str, int]] = set()
    out: list[Candidate] = []

    def _add(c: Candidate | None) -> None:
        if c is None or not c.name or (c.content_type, c.tmdb_id) in seen:
            return
        seen.add((c.content_type, c.tmdb_id))
        out.append(c)

    if current is not None:
        _add(_by_id(*current))
    for q in queries[:MAX_QUERIES]:
        for c in _search(q, api_key):
            _add(c)
    out = out[:MAX_CANDIDATES]
    for c in out:
        _enrich(c, api_key)
    return out


async def _store(job_id: int, payload: dict | None) -> None:
    async with async_session() as session:
        job = await session.get(DiscJob, job_id)
        if job is None:
            return
        job.ai_identity_json = json.dumps(payload) if payload is not None else None
        session.add(job)
        await session.commit()
    await ws_manager.broadcast_job_update(
        job_id, None, ai_identity_json=json.dumps(payload) if payload is not None else ""
    )


def _identity(job: DiscJob) -> tuple:
    return (
        job.tmdb_id,
        job.content_type.value if job.content_type else None,
        job.detected_title,
        job.detected_season,
    )


async def suggest_identity(job_id: int, why: str) -> dict | None:
    """Ask the AI for the disc's identity and store (or apply) its pick.

    Returns the stored payload, or None when the check did not run.
    """
    from app.core.ai_client import (
        LOCAL_COMPLETION_MAX_TOKENS,
        LOCAL_PROVIDERS,
        ai_is_configured,
        complete_json,
    )
    from app.matcher.llm_episode_matcher import REMOTE_MAX_TOKENS, REMOTE_TIMEOUT_SECONDS
    from app.services.config_service import get_config

    config = await get_config()
    if not getattr(config, "ai_identity_suggestions", False):
        return None
    if not ai_is_configured(config.ai_provider, config.ai_api_key) or not config.tmdb_api_key:
        return None
    safe_job = sanitize_log_value(job_id)

    async with async_session() as session:
        job = await session.get(DiscJob, job_id)
        if job is None:
            return None
        titles = (
            (await session.execute(select(DiscTitle).where(DiscTitle.job_id == job_id)))
            .scalars()
            .all()
        )
        titles = sorted(titles, key=lambda t: t.title_index)
        before = _identity(job)
        evidence = DiscEvidence(
            volume_label=job.volume_label or "",
            track_names=track_base_names([t.suggested_filename for t in titles])[:3],
            tracks=[
                (round((t.duration_seconds or 0) / 60), t.chapter_count or 0) for t in titles[:30]
            ],
            current_guess=(
                f"{job.content_type.value if job.content_type else 'unknown'} "
                f'"{job.detected_title or job.volume_label}"'
                + (f" (TMDB {job.tmdb_id})" if job.tmdb_id else "")
            ),
            why_unsure=why,
        )
        current = (
            (job.content_type.value, int(job.tmdb_id))
            if job.tmdb_id and job.content_type and job.content_type.value in ("movie", "tv")
            else None
        )
        queries: list[str] = []
        for q in [
            *evidence.track_names[:2],
            *label_queries(job.volume_label or ""),
            job.detected_title,
        ]:
            if q and q not in queries:
                queries.append(q)

    await _store(job_id, {"status": "pending"})
    logger.info(f"Job {safe_job}: asking the AI which movie or show this disc is ({why})")

    try:
        candidates = await asyncio.to_thread(
            gather_candidates, queries, current, config.tmdb_api_key
        )
        if not candidates:
            logger.info(f"Job {safe_job}: AI identity check found no TMDB candidates")
            await _store(job_id, {"status": "none", "reason": "No TMDB candidates found"})
            return None
        is_local = config.ai_provider in LOCAL_PROVIDERS
        raw = await complete_json(
            prompt=build_prompt(evidence, candidates),
            schema=RESPONSE_SCHEMA,
            provider=config.ai_provider,
            api_key=config.ai_api_key,
            model=getattr(config, "ai_model", "") or None,
            # Reasoning models spend output tokens thinking before the JSON.
            max_tokens=LOCAL_COMPLETION_MAX_TOKENS if is_local else REMOTE_MAX_TOKENS,
            base_url=getattr(config, "ai_local_base_url", "") or "",
            timeout=None if is_local else REMOTE_TIMEOUT_SECONDS,
        )
        suggestion = validate_answer(raw, candidates)
    except Exception as e:  # noqa: BLE001 — a failed check only means no suggestion
        logger.warning(f"Job {safe_job}: AI identity check failed: {e}", exc_info=True)
        await _store(job_id, {"status": "failed"})
        return None

    # The person may have answered while the AI was thinking; their answer wins.
    async with async_session() as session:
        job = await session.get(DiscJob, job_id)
        if job is None or _identity(job) != before:
            logger.info(f"Job {safe_job}: identity changed during the AI check; dropping it")
            if job is not None and job.ai_identity_json:
                await _store(job_id, None)
            return None
        state = job.state

    if suggestion is None:
        logger.info(f"Job {safe_job}: the AI did not pick a candidate")
        await _store(job_id, {"status": "none", "reason": "The AI was not sure"})
        return None

    payload = {**suggestion.to_dict(), "status": "ready"}
    logger.info(
        f"Job {safe_job}: AI suggests {suggestion.content_type} '{suggestion.name}' "
        f"(TMDB {suggestion.tmdb_id}, season {suggestion.season}) at "
        f"{suggestion.confidence:.0%}: {suggestion.reason}"
    )

    if getattr(config, "ai_auto_accept", False):
        blocker = auto_accept_blocker(suggestion, candidates, evidence)
        if blocker is None and state not in (JobState.REVIEW_NEEDED, JobState.RIPPING):
            blocker = f"job is {state.value}"
        if blocker is None:
            from app.services.job_manager import job_manager

            try:
                await job_manager.re_identify_job(
                    job_id,
                    suggestion.name,
                    suggestion.content_type,
                    suggestion.season,
                    suggestion.tmdb_id,
                )
            except ValueError as e:
                blocker = str(e)
            else:
                payload["status"] = "applied"
                logger.info(f"Job {safe_job}: AI identity applied without review")
        if blocker is not None:
            payload["auto_accept_blocked"] = blocker

    await _store(job_id, payload)
    return payload
