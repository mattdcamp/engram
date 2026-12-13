"""Engram v2 endpoints.

Kept apart from ``routes.py`` so the v2 surface stays easy to find. Each
endpoint is a thin read over the pipeline's own records; the rules live in
``app.core`` where they can be tested without a server.
"""

from __future__ import annotations

import asyncio
from dataclasses import asdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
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
from app.core.review_sources import SourceStance
from app.database import get_session
from app.models.disc_job import DiscJob, DiscTitle
from app.services.destination_preview import Decision, preview_destinations

router = APIRouter(prefix="/api", tags=["v2"])


class ReviewReasonResponse(BaseModel):
    """Why a track is where it is.

    ``evidence`` keys by ``code``: ``library_conflict``: ``existing_path`` (str or
    null), ``conflict_resolution`` (the title's recorded choice or null),
    ``message``. ``rip_failed``: ``error`` (the rip failure code),
    ``rerip_attempts`` (int), ``rerip_possible`` (the manual Re-rip would be
    accepted), ``auto_rerip`` (reinserting the disc re-rips it).
    ``held_extra``: ``minutes``, ``policy`` ("ask"). ``organize_failed``:
    ``message``, ``previous`` (the code it replaced). ``episode_conflict``:
    ``also_indices``, ``shared_episodes``. A TV reason carrying a backend
    review notice adds ``notice`` (e.g. "multi_episode_detected").
    """

    code: ReasonCode
    text: str
    evidence: dict[str, Any]


class ReviewSourceDetailResponse(BaseModel):
    """One short fact behind a source's answer ("Samples": "6 of 10 matched")."""

    label: str
    value: str


class ReviewSourceResponse(BaseModel):
    """A source that had a say on a disc's identity or a track's episode.

    ``key``: ``you``, ``ai``, ``dialogue``, ``fingerprint``, ``heuristics``,
    ``tmdb``, ``discdb``, ``network``, ``runtime``, ``ai_name``, ``import``.
    ``confidence`` is the source's own, 0..1, as it first measured it (never
    the 1.0 review writes); null where the source measures none (a DiscDB hit,
    a runtime rule, a person's choice). ``stance`` is relative to the answer
    as it stands: ``picked`` it, ``agrees``, ``disagrees``, ``unsure`` (ran,
    no answer) or ``info`` (answers another question).
    """

    key: str
    label: str
    confidence: float | None
    stance: SourceStance
    summary: str
    details: list[ReviewSourceDetailResponse]


class ReviewTrackResponse(BaseModel):
    """One track: its group, why it is there, and what the reviewer should do."""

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
    sources: list[ReviewSourceResponse] = Field(
        description="Who had a say on this track's episode, the one that picked it first."
    )


class ReviewGroupResponse(BaseModel):
    """A section of the review page, with its tracks in disc order."""

    key: GroupKey
    label: str
    title_ids: list[int]
    collapsed: bool
    summary: str


class ReviewBlockerResponse(BaseModel):
    """What stops (or, for runtime_mismatch, rip_failed and season_unknown,
    qualifies) the primary action. ``count`` is the tracks concerned, 0 when
    job-wide; for season_unknown it is the tracks still needing an episode."""

    code: BlockerCode
    text: str
    count: int


class ReviewPrimaryActionResponse(BaseModel):
    """The one button that moves the disc on."""

    code: PrimaryCode
    label: str
    enabled: bool
    title_id: int | None = Field(
        description="The track the action files or resolves (file_movie, resolve_conflict)."
    )
    requires_confirmation: bool = Field(
        description="A warning (runtime mismatch) the reviewer confirms with a second tap."
    )
    keeps_extras: int = Field(
        description=(
            "file_movie: held extras kept and filed into Extras/ with the feature. "
            "file_as_extras: tracks filed as extras. Otherwise 0."
        )
    )
    deletes_rips: int = Field(
        description="file_movie: other rips deleted from staging when the feature is filed."
    )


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
    identity_sources: list[ReviewSourceResponse] = Field(
        description="Who had a say on what the disc is, the one that picked it first."
    )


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


class DestinationDecision(BaseModel):
    title_id: int
    episode_code: str | None = Field(
        default=None,
        max_length=40,
        description=(
            "TV: an episode code, ``extra`` or ``skip``. "
            "Movie: leave out for the feature, or ``extra`` / ``skip``."
        ),
    )
    edition: str | None = Field(default=None, max_length=80)


class DestinationsRequest(BaseModel):
    decisions: list[DestinationDecision] = Field(max_length=500)


class DestinationResponse(BaseModel):
    title_id: int
    path: str | None = Field(description="The full library path; null when the track is not filed.")
    relative_path: str | None = Field(description="The same path from the library folder down.")
    is_folder: bool = Field(
        description="The path is the folder the file goes into (a movie's Extras)."
    )
    exists: bool = Field(description="Another file already holds this place in the library.")
    problem: str | None = Field(description="Why no path could be worked out, in words.")


class DestinationsResponse(BaseModel):
    destinations: list[DestinationResponse]


@router.post("/jobs/{job_id}/review/destinations", response_model=DestinationsResponse)
async def preview_review_destinations(
    request: DestinationsRequest,
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DestinationsResponse:
    """Where the given review decisions would file each track. Moves nothing.

    The paths come from the organizer's own naming, so they are the ones filing
    would use; ``exists`` says a file is already in that place.
    """
    from app.api.history_edit_routes import _job_info, _roots

    titles = list(
        (await session.execute(select(DiscTitle).where(DiscTitle.job_id == job.id))).scalars().all()
    )
    info = _job_info(job, titles)
    sources = {t.id or 0: t.output_filename for t in titles}
    decisions = [Decision(d.title_id, d.episode_code, d.edition) for d in request.decisions]
    roots = await _roots()
    # Off the event loop: an {episode_title} format asks TMDB (cached) for the roster.
    found = await asyncio.to_thread(preview_destinations, info, sources, decisions, roots)
    return DestinationsResponse(destinations=[DestinationResponse(**asdict(d)) for d in found])


NOTE_MAX_LENGTH = 2000


class NoteRequest(BaseModel):
    note: str | None = Field(
        default=None,
        max_length=NOTE_MAX_LENGTH,
        description="The note. Empty or null removes it.",
    )


class NoteResponse(BaseModel):
    job_id: int
    note: str | None


@router.put("/jobs/{job_id}/note", response_model=NoteResponse)
async def set_job_note(
    request: NoteRequest,
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> NoteResponse:
    """Write, change or remove the user's note on a disc.

    Works on a disc in any state, finished ones included. The note is only
    shown back: nothing in Engram reads it.
    """
    job.note = (request.note or "").strip() or None
    session.add(job)
    await session.commit()
    return NoteResponse(job_id=job.id or 0, note=job.note)


class JellyfinLinkResponse(BaseModel):
    """Where a finished disc's movie or show is in Jellyfin.

    ``configured`` false: no Jellyfin address and key are saved, show nothing.
    ``found`` false: Jellyfin has not scanned it in yet (or could not be asked).
    """

    configured: bool
    found: bool
    url: str | None = None


@router.get("/jobs/{job_id}/jellyfin", response_model=JellyfinLinkResponse)
async def get_job_jellyfin_link(
    job: Annotated[DiscJob, Depends(get_job_or_404)],
) -> JellyfinLinkResponse:
    """Look the disc's TMDB id up in Jellyfin and return a link that opens it.

    The lookup runs here so the Jellyfin key never reaches the browser. Never
    an error for a Jellyfin problem: that reads as not found.
    """
    from app.services import jellyfin_service
    from app.services.config_service import get_config

    config = await get_config()
    if not jellyfin_service.configured(config):
        return JellyfinLinkResponse(configured=False, found=False)
    content_type = getattr(job.content_type, "value", job.content_type) or ""
    link = await jellyfin_service.find_item(
        config, str(content_type), job.tmdb_id, job.tmdb_name or job.detected_title
    )
    if link is None:
        return JellyfinLinkResponse(configured=True, found=False)
    return JellyfinLinkResponse(configured=True, found=True, url=link.url)
