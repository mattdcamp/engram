"""Engram v2 endpoints.

Kept apart from ``routes.py`` so the v2 surface stays easy to find. Each
endpoint is a thin read over the pipeline's own records; the rules live in
``app.core`` where they can be tested without a server.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.api.routes import get_job_or_404
from app.core.review_plan import (
    BlockerCode,
    GroupKey,
    PrimaryCode,
    ReasonCode,
    SuggestedAction,
    build_review_plan,
)
from app.database import get_session
from app.models.disc_job import DiscJob, DiscTitle

router = APIRouter(prefix="/api", tags=["v2"])


class ReviewReasonResponse(BaseModel):
    code: ReasonCode
    text: str
    evidence: dict[str, Any]


class ReviewTrackResponse(BaseModel):
    title_id: int
    title_index: int
    duration_seconds: int
    state: str
    group: GroupKey
    suggested_action: SuggestedAction
    reason: ReviewReasonResponse
    matched_episode: str | None
    match_confidence: float
    video_resolution: str | None
    is_extra: bool


class ReviewGroupResponse(BaseModel):
    key: GroupKey
    label: str
    title_ids: list[int]
    collapsed: bool
    summary: str


class ReviewBlockerResponse(BaseModel):
    code: BlockerCode
    text: str
    count: int


class ReviewPrimaryActionResponse(BaseModel):
    code: PrimaryCode
    label: str
    enabled: bool
    title_id: int | None
    requires_confirmation: bool


class ReviewPlanResponse(BaseModel):
    """What the review page shows for a job, and why."""

    job_id: int
    content_type: str
    job_state: str
    review_reason: str | None
    extras_policy: str
    groups: list[ReviewGroupResponse]
    tracks: list[ReviewTrackResponse]
    blockers: list[ReviewBlockerResponse]
    primary_action: ReviewPrimaryActionResponse


@router.get("/jobs/{job_id}/review-plan", response_model=ReviewPlanResponse)
async def get_review_plan(
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ReviewPlanResponse:
    """Group a job's tracks for review, with each track's reason and suggested action.

    Read-only. Groups: ``features``/``alternates`` (movie) or ``episodes``,
    then ``extras``, ``not_ripped``, ``failed``, ``done``. Extras start
    collapsed when the extras setting skips them. ``blockers`` say what stops
    the disc being filed; ``primary_action`` is the one button that files it.
    """
    from app.services.config_service import get_config

    titles = (
        (await session.execute(select(DiscTitle).where(DiscTitle.job_id == job.id))).scalars().all()
    )
    config = await get_config()
    plan = build_review_plan(
        job,
        list(titles),
        extras_policy=config.extras_policy or "keep",
        tmdb_configured=bool(config.tmdb_api_key),
    )
    return ReviewPlanResponse.model_validate(asdict(plan))
