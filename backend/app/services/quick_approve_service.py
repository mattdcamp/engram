"""Quick approve from a phone alert: read the disc, decide (``app.core.quick_approve``), apply.

``evaluate`` is what the quick screen shows and what the alert checks before
offering the "Add to library" action; ``approve`` decides again on fresh rows
and applies exactly the review page's approve-all request (the TV batch, or
the film's single review), so the page, the alert and the service worker
share one rule.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from loguru import logger
from sqlmodel import select

from app import database
from app.core.quick_approve import QuickDecision, decide, destinations_to_check
from app.core.review_plan import build_review_plan
from app.models.disc_job import DiscJob, DiscTitle

# One approve at a time: a double tap, or the alert action racing the page,
# finds the disc already decided on the second pass and is refused.
_approve_lock = asyncio.Lock()


class QuickRefused(Exception):
    """The disc can't be approved in one tap. The message is user-facing."""


@dataclass(frozen=True)
class Evaluation:
    job: DiscJob
    decision: QuickDecision


async def _destinations(job: DiscJob, titles: list[DiscTitle], pairs) -> tuple[dict, dict]:
    """(in_library, problems) by title id, from the destination preview the review page uses."""
    if not pairs:
        return {}, {}
    from app.api.history_edit_routes import _job_info, _roots
    from app.services.destination_preview import Decision, preview_destinations

    info = _job_info(job, titles)
    sources = {t.id or 0: t.output_filename for t in titles}
    decisions = [Decision(title_id, code) for title_id, code in pairs]
    roots = await _roots()
    found = await asyncio.to_thread(preview_destinations, info, sources, decisions, roots)
    return (
        {d.title_id: bool(d.exists) for d in found},
        {d.title_id: d.problem for d in found if d.problem},
    )


async def evaluate(job_id: int) -> Evaluation | None:
    """What one tap would do for this disc, or why it can't. None: no such job."""
    from app.services.config_service import get_config

    async with database.async_session() as session:
        job = await session.get(DiscJob, job_id)
        if job is None:
            return None
        titles = list(
            (await session.execute(select(DiscTitle).where(DiscTitle.job_id == job_id)))
            .scalars()
            .all()
        )
    config = await get_config()
    plan = build_review_plan(
        job,
        titles,
        extras_policy=config.extras_policy or "keep",
        tmdb_configured=bool(config.tmdb_api_key),
    )
    pairs = destinations_to_check(plan) if plan.job_state == "review_needed" else []
    try:
        in_library, problems = await _destinations(job, titles, pairs)
    except Exception as exc:  # noqa: BLE001 - an unreadable library refuses, never guesses
        logger.warning(f"Job {job_id}: quick approve could not check the library: {exc!r}")
        return Evaluation(
            job,
            QuickDecision(ready=False, reason="Couldn't check what is in the library."),
        )
    return Evaluation(job, decide(plan, job, in_library, problems))


async def approve(job_id: int, expect: str | None = None) -> Evaluation | None:
    """Decide again and apply. Raises ``QuickRefused``; None: no such job.

    ``expect`` is the digest the screen showed: when given and the disc has
    changed since, nothing is applied.
    """
    from app.services.job_manager import job_manager

    async with _approve_lock:
        evaluation = await evaluate(job_id)
        if evaluation is None:
            return None
        decision = evaluation.decision
        if not decision.ready:
            raise QuickRefused(decision.reason or "Needs a look on the full review.")
        if expect and expect != decision.digest:
            raise QuickRefused("The disc changed since you looked. Check it again.")
        try:
            if decision.kind == "movie" and decision.movie_title_id is not None:
                # "skip": should a copy appear in the library meanwhile, it is
                # kept, never replaced by the configured default.
                await job_manager.apply_review(
                    job_id, decision.movie_title_id, conflict_resolution="skip"
                )
            else:
                await job_manager.apply_review_batch(job_id, list(decision.decisions))
        except ValueError as exc:
            raise QuickRefused(str(exc)) from exc
        logger.info(
            f"Job {job_id}: added to the library from quick approve "
            f"({len(decision.adding)} added, {len(decision.skipping)} skipped)"
        )
        return evaluation
