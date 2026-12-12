"""History: one disc's full story, removing records, and edits after filing.

- ``GET /api/history/{job_id}``: what was ripped, what each track became and
  where its file went, what Engram chose versus what the user chose, earlier
  rips of the same disc, and the edits made since.
- ``DELETE /api/history/{job_id}`` and ``POST /api/history/remove``: take
  records out of History. Library files are never touched.
- ``POST /api/history/{job_id}/edit/preview`` and ``.../edit/apply``: change
  the disc's identity, or one track's assignment, after it was filed. Preview
  returns the plan (every file move, every problem); apply re-plans, checks the
  plan is the one previewed (``token``), and carries it out all or nothing.

The planning and file-moving rules live in ``app.services.history_edits``.
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import logging
from collections import defaultdict
from dataclasses import asdict
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import or_, select

from app.api.routes import HistoryOutcome, _history_filters, get_job_or_404
from app.core.review_plan import LOW_CONFIDENCE
from app.core.security import sanitize_log_value
from app.database import get_session
from app.models.disc_job import (
    TERMINAL_JOB_STATES,
    ContentType,
    DiscJob,
    DiscTitle,
    JobState,
    TitleState,
)
from app.models.history_edit import HistoryEdit
from app.services import history_edits as he
from app.services.choice_record import (
    USER_MATCH_SOURCES,
    record_auto_choice,
    record_auto_identity,
)
from app.services.history_view import (
    CSV_COLUMNS,
    history_csv_rows,
    identity_choice,
    job_outcome,
    missing_files,
    track_choice,
)
from app.services.prior_rips import prior_outcome, prior_rips

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["history"])

Session = Annotated[AsyncSession, Depends(get_session)]
Job = Annotated[DiscJob, Depends(get_job_or_404)]

# One edit at a time per disc: two applies racing would each plan against a
# library the other is changing.
_edit_locks: dict[int, asyncio.Lock] = defaultdict(asyncio.Lock)

# The organizer's own "not configured" placeholders for the library paths.
_UNSET_PATHS = {"", ".", "./library/tv", "./library/movies"}


# ---------------------------------------------------------------------------
# Response models
# ---------------------------------------------------------------------------


class HistoryPick(BaseModel):
    matched_episode: str | None = None
    is_extra: bool = False
    edition: str | None = None
    confidence: float | None = None
    source: str | None = None


class TrackChoiceResponse(BaseModel):
    """Engram's assignment and the user's, where recorded (None = not recorded / none)."""

    engram: HistoryPick | None = None
    user: HistoryPick | None = None
    decided_at: str | None = None


class IdentityPick(BaseModel):
    title: str | None = None
    tmdb_id: int | None = None
    tmdb_name: str | None = None
    year: int | None = None
    content_type: str | None = None
    season: int | None = None
    source: str | None = None
    confidence: float | None = None


class IdentityChoiceResponse(BaseModel):
    engram: IdentityPick | None = None
    user: IdentityPick | None = None
    decided_at: str | None = None


class TrackRipBefore(BaseModel):
    job_id: int
    outcome: str
    filed_as: str | None = None
    created_at: str | None = None


class HistoryTrackResponse(BaseModel):
    title_id: int
    title_index: int
    duration_seconds: int
    file_size_bytes: int
    video_resolution: str | None = None
    state: str
    # What the track became: filed / extra / skipped / discarded / did_not_rip /
    # in_review / unfinished (``prior_rips.prior_outcome``).
    outcome: str
    matched_episode: str | None = None
    is_extra: bool = False
    edition: str | None = None
    match_confidence: float = 0.0
    match_source: str | None = None
    organized_to: str | None = None
    # The file is no longer at ``organized_to``: moved, renamed or deleted since.
    file_missing: bool = False
    output_filename: str | None = None
    choice: TrackChoiceResponse
    ripped_before: list[TrackRipBefore] = []


class EarlierRipResponse(BaseModel):
    """An earlier job of the same disc: "you already have this"."""

    job_id: int
    created_at: str | None = None
    outcome: str
    title: str | None = None
    matching_tracks: int
    filed_tracks: int


class MoveResponse(BaseModel):
    title_id: int | None = None
    role: Literal["media", "sidecar"]
    source: str
    target: str


class HistoryEditResponse(BaseModel):
    id: int
    title_id: int | None = None
    kind: str
    summary: str
    before: dict[str, Any]
    after: dict[str, Any]
    moves: list[MoveResponse]
    record_only: bool
    created_at: str | None = None


class HistoryDetailResponse(BaseModel):
    id: int
    volume_label: str
    content_type: str
    state: str
    outcome: str
    detected_title: str | None = None
    tmdb_id: int | None = None
    tmdb_name: str | None = None
    tmdb_year: int | None = None
    detected_season: int | None = None
    disc_number: int = 1
    error_message: str | None = None
    created_at: str | None = None
    completed_at: str | None = None
    final_path: str | None = None
    note: str | None = None
    # Edits after filing are offered for a filed disc only.
    editable: bool
    identity: IdentityChoiceResponse
    tracks: list[HistoryTrackResponse]
    earlier_rips: list[EarlierRipResponse]
    edits: list[HistoryEditResponse]


class RemoveRequest(BaseModel):
    job_ids: list[int] = Field(..., min_length=1, max_length=500)


class RemoveRefusal(BaseModel):
    job_id: int
    reason: str


class RemoveResponse(BaseModel):
    removed: list[int]
    refused: list[RemoveRefusal]


class IdentityChangeBody(BaseModel):
    title: str = Field(..., min_length=1, max_length=300)
    content_type: Literal["tv", "movie"]
    tmdb_id: int | None = None
    year: int | None = Field(None, ge=1870, le=2200)
    season: int | None = Field(None, ge=0, le=500)


class TrackChangeBody(BaseModel):
    title_id: int
    kind: Literal["episode", "extra", "movie"]
    episode_code: str | None = Field(None, max_length=40)
    edition: str | None = Field(None, max_length=120)


class EditRequest(BaseModel):
    kind: Literal["identity", "track"]
    identity: IdentityChangeBody | None = None
    track: TrackChangeBody | None = None

    @model_validator(mode="after")
    def _one_change(self) -> EditRequest:
        if self.kind == "identity" and self.identity is None:
            raise ValueError("identity is required for an identity edit")
        if self.kind == "track" and self.track is None:
            raise ValueError("track is required for a track edit")
        return self


class ApplyRequest(BaseModel):
    request: EditRequest
    token: str = Field(..., min_length=1, max_length=64)
    # Update the record without moving any file (the files are missing).
    record_only: bool = False


class ProblemResponse(BaseModel):
    code: str
    message: str
    blocking: bool
    title_id: int | None = None
    path: str | None = None


class ChangeResponse(BaseModel):
    title_id: int | None = None
    field: str
    before: Any = None
    after: Any = None


class EditPlanResponse(BaseModel):
    job_id: int
    kind: Literal["identity", "track"]
    summary: str
    moves: list[MoveResponse]
    changes: list[ChangeResponse]
    problems: list[ProblemResponse]
    folders_to_tidy: list[str]
    record_only_possible: bool
    can_apply: bool
    token: str


class StuckMove(BaseModel):
    source: str
    target: str
    error: str


class EditApplyResponse(BaseModel):
    """``applied``: done. ``plan_changed``: the library or record changed since the
    preview; ``plan`` is the new one. ``blocked``: the plan has problems.
    ``failed``: a move failed; ``rolled_back`` says whether everything was put back,
    ``stuck`` lists any move that could not be."""

    status: Literal["applied", "plan_changed", "blocked", "failed"]
    message: str
    plan: EditPlanResponse
    moved: list[MoveResponse] = []
    rolled_back: bool = False
    stuck: list[StuckMove] = []
    folders_removed: list[str] = []
    edit: HistoryEditResponse | None = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _value(v: Any) -> Any:
    return v.value if hasattr(v, "value") else v


async def _titles(session: AsyncSession, job_id: int) -> list[DiscTitle]:
    result = await session.execute(
        select(DiscTitle).where(DiscTitle.job_id == job_id).order_by(DiscTitle.title_index)
    )
    return list(result.scalars().all())


def _edit_response(row: HistoryEdit) -> HistoryEditResponse:
    def parse(raw: str, fallback):
        try:
            value = json.loads(raw or "")
        except (json.JSONDecodeError, TypeError):
            return fallback
        return value if isinstance(value, type(fallback)) else fallback

    moves = [
        MoveResponse(**m)
        for m in parse(row.moves_json, [])
        if isinstance(m, dict) and {"role", "source", "target"} <= m.keys()
    ]
    return HistoryEditResponse(
        id=row.id or 0,
        title_id=row.title_id,
        kind=row.kind,
        summary=row.summary,
        before=parse(row.before_json, {}),
        after=parse(row.after_json, {}),
        moves=moves,
        record_only=row.record_only,
        created_at=_iso(row.created_at),
    )


def _filed(title: DiscTitle) -> bool:
    return title.state == TitleState.COMPLETED and bool(title.organized_to)


def _job_info(job: DiscJob, titles: list[DiscTitle]) -> he.JobInfo:
    content_type = _value(job.content_type)
    return he.JobInfo(
        job_id=job.id or 0,
        content_type=content_type,
        title=job.detected_title or job.volume_label,
        tmdb_name=job.tmdb_name,
        tmdb_id=job.tmdb_id,
        year=job.tmdb_year,
        season=job.detected_season,
        disc_number=job.disc_number or 1,
        episode_namespace=job.episode_namespace,
        tracks=tuple(
            he.TrackInfo(
                title_id=t.id or 0,
                title_index=t.title_index,
                organized_to=t.organized_to,
                matched_episode=t.matched_episode,
                is_extra=bool(t.is_extra),
                edition=t.edition,
                filed=_filed(t),
                episode_ordering=t.episode_ordering,
            )
            for t in titles
        ),
    )


async def _roots() -> he.Roots:
    from app.services.config_service import get_config

    cfg = await get_config()

    def root(value: str | None) -> Path | None:
        if not value or str(value).strip() in _UNSET_PATHS:
            return None
        return Path(value).expanduser()

    return he.Roots(tv=root(cfg.library_tv_path), movies=root(cfg.library_movies_path), cfg=cfg)


def _plan(info: he.JobInfo, request: EditRequest, roots: he.Roots) -> he.Plan:
    raw = request.model_dump(mode="json")
    if request.kind == "identity":
        body = request.identity
        assert body is not None
        change = he.IdentityChange(
            title=body.title.strip(),
            content_type=body.content_type,
            tmdb_id=body.tmdb_id,
            year=body.year,
            season=body.season,
        )
        return he.plan_identity_change(info, change, roots, raw)
    body = request.track
    assert body is not None
    change = he.TrackChange(
        title_id=body.title_id,
        kind=body.kind,
        episode_code=body.episode_code,
        edition=body.edition,
    )
    return he.plan_track_change(info, change, roots, raw)


def _plan_response(plan: he.Plan) -> EditPlanResponse:
    return EditPlanResponse(**plan.to_dict())


def _require_editable(job: DiscJob) -> None:
    if job.state != JobState.COMPLETED:
        raise HTTPException(
            status_code=409,
            detail="Only a disc that was added to the library can be edited after the fact "
            f"(this one is {_value(job.state)}).",
        )
    if job.destination_mode == "in_place":
        raise HTTPException(
            status_code=409,
            detail="This disc was imported in place, so its files are not in Engram's "
            "library folders. Rename them by hand.",
        )


async def _make_plan(job: DiscJob, request: EditRequest, session: AsyncSession) -> he.Plan:
    titles = await _titles(session, job.id or 0)
    info = _job_info(job, titles)
    roots = await _roots()
    try:
        # The naming functions may fetch (cached) episode titles; keep the loop free.
        return await asyncio.to_thread(_plan, info, request, roots)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e)) from None


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------


@router.get(
    "/history/export.csv",
    response_class=Response,
    responses={200: {"content": {"text/csv": {}}, "description": "History as a CSV file"}},
)
async def export_history_csv(
    session: Session,
    content_type: str | None = None,
    q: str | None = Query(None, max_length=200),
    outcome: HistoryOutcome | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> Response:
    """History as a spreadsheet: one row per track, newest disc first.

    Takes the History list's search and filters, so the file holds what the
    list shows. Records removed from History are left out.
    """
    filters = _history_filters(None, False, content_type, q, outcome, date_from, date_to)
    jobs = (
        (
            await session.execute(
                select(DiscJob)
                .where(*filters)
                .order_by(DiscJob.completed_at.desc().nulls_last(), DiscJob.created_at.desc())
            )
        )
        .scalars()
        .all()
    )
    by_job: dict[int, list[DiscTitle]] = defaultdict(list)
    job_ids = [job.id for job in jobs if job.id is not None]
    # In batches: SQLite caps the number of values in one IN (...).
    for start in range(0, len(job_ids), 500):
        batch = job_ids[start : start + 500]
        rows = await session.execute(select(DiscTitle).where(DiscTitle.job_id.in_(batch)))
        for title in rows.scalars().all():
            by_job[title.job_id].append(title)

    out = io.StringIO(newline="")
    writer = csv.writer(out)
    writer.writerow(CSV_COLUMNS)
    for job in jobs:
        writer.writerows(history_csv_rows(job, by_job.get(job.id or 0, [])))
    name = f"engram-history-{datetime.now(UTC):%Y-%m-%d}.csv"
    return Response(
        # The byte-order mark makes Excel read the file as UTF-8.
        content="\ufeff" + out.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{name}"'},
    )


# ---------------------------------------------------------------------------
# Library drift
# ---------------------------------------------------------------------------

# The newest filed tracks looked at per request: each costs a look at the disk.
DRIFT_LIMIT = 3000


class DriftedFile(BaseModel):
    job_id: int
    title_id: int
    title_index: int
    disc_title: str
    matched_episode: str | None = None
    is_extra: bool = False
    organized_to: str
    completed_at: str | None = None


class DriftResponse(BaseModel):
    checked: int = Field(description="Filed tracks whose file was looked for.")
    truncated: bool = Field(description="There were more filed tracks than are checked at once.")
    missing: list[DriftedFile] = Field(description="Tracks whose file is gone, newest disc first.")


@router.get("/history/drift", response_model=DriftResponse)
async def get_library_drift(session: Session) -> DriftResponse:
    """Filed tracks whose file is no longer where Engram put it.

    A file renamed, moved or deleted by hand after filing leaves History
    pointing at nothing. Read-only: this only looks, newest discs first, at
    most ``DRIFT_LIMIT`` tracks. Discs removed from History are left out.
    """
    rows = (
        await session.execute(
            select(DiscTitle, DiscJob)
            .join(DiscJob, DiscJob.id == DiscTitle.job_id)
            .where(
                DiscJob.state == JobState.COMPLETED,
                DiscJob.history_removed_at.is_(None),
                DiscTitle.state == TitleState.COMPLETED,
                DiscTitle.organized_to.is_not(None),
                DiscTitle.organized_to != "",
            )
            .order_by(
                DiscJob.completed_at.desc().nulls_last(), DiscJob.id.desc(), DiscTitle.title_index
            )
            .limit(DRIFT_LIMIT + 1)
        )
    ).all()
    truncated = len(rows) > DRIFT_LIMIT
    rows = rows[:DRIFT_LIMIT]
    gone = await asyncio.to_thread(missing_files, [title.organized_to for title, _ in rows])
    return DriftResponse(
        checked=len(rows),
        truncated=truncated,
        missing=[
            DriftedFile(
                job_id=job.id or 0,
                title_id=title.id or 0,
                title_index=title.title_index,
                disc_title=job.tmdb_name or job.detected_title or job.volume_label or "",
                matched_episode=title.matched_episode,
                is_extra=bool(title.is_extra),
                organized_to=title.organized_to,
                completed_at=_iso(job.completed_at),
            )
            for title, job in rows
            if title.organized_to in gone
        ],
    )


# ---------------------------------------------------------------------------
# Spot checks
# ---------------------------------------------------------------------------


class SpotCheck(BaseModel):
    job_id: int
    title_id: int
    title_index: int
    disc_title: str
    matched_episode: str
    match_confidence: float
    match_source: str | None = None
    organized_to: str | None = None
    completed_at: str | None = None


class SpotChecksResponse(BaseModel):
    below: float = Field(description="Matches under this confidence are listed.")
    tracks: list[SpotCheck] = Field(description="Newest disc first.")


@router.get("/history/spot-checks", response_model=SpotChecksResponse)
async def get_spot_checks(
    session: Session,
    limit: int = Query(50, ge=1, le=200),
) -> SpotChecksResponse:
    """Episodes Engram filed on a weak match that nobody has looked at.

    A filed episode whose match was under the review plan's ``LOW_CONFIDENCE``
    and that no person decided or changed (at review or from History). These
    are the ones worth a second look. Read-only; discs removed from History
    are left out.
    """
    rows = (
        await session.execute(
            select(DiscTitle, DiscJob)
            .join(DiscJob, DiscJob.id == DiscTitle.job_id)
            .where(
                DiscJob.state == JobState.COMPLETED,
                DiscJob.history_removed_at.is_(None),
                DiscTitle.state == TitleState.COMPLETED,
                DiscTitle.is_extra.is_(False),
                DiscTitle.matched_episode.is_not(None),
                DiscTitle.match_confidence > 0,
                DiscTitle.match_confidence < LOW_CONFIDENCE,
                # Never decided by a person: not at review, and not changed since.
                DiscTitle.auto_choice_json.is_(None),
                or_(
                    DiscTitle.match_source.is_(None),
                    DiscTitle.match_source.notin_(USER_MATCH_SOURCES),
                ),
            )
            .order_by(
                DiscJob.completed_at.desc().nulls_last(), DiscJob.id.desc(), DiscTitle.title_index
            )
            .limit(limit)
        )
    ).all()
    return SpotChecksResponse(
        below=LOW_CONFIDENCE,
        tracks=[
            SpotCheck(
                job_id=job.id or 0,
                title_id=title.id or 0,
                title_index=title.title_index,
                disc_title=job.tmdb_name or job.detected_title or job.volume_label or "",
                matched_episode=title.matched_episode,
                match_confidence=title.match_confidence,
                match_source=title.match_source,
                organized_to=title.organized_to,
                completed_at=_iso(job.completed_at),
            )
            for title, job in rows
        ],
    )


# ---------------------------------------------------------------------------
# Detail
# ---------------------------------------------------------------------------


@router.get("/history/{job_id}", response_model=HistoryDetailResponse)
async def get_history_detail(
    job: Job,
    session: Session,
) -> HistoryDetailResponse:
    """One disc's full History record."""
    titles = await _titles(session, job.id or 0)
    earlier = await prior_rips(session, job, titles)

    gone = await asyncio.to_thread(
        missing_files, [t.organized_to for t in titles if _filed(t) and t.organized_to]
    )
    tracks = []
    by_job: dict[int, dict] = {}
    for t in titles:
        outcome, _ = prior_outcome(t, job)
        before = earlier.get(t.id or -1, [])
        for rip in before:
            entry = by_job.setdefault(rip.job_id, {"matching": 0, "filed": 0})
            entry["matching"] += 1
            if rip.outcome in ("filed", "extra"):
                entry["filed"] += 1
        tracks.append(
            HistoryTrackResponse(
                title_id=t.id or 0,
                title_index=t.title_index,
                duration_seconds=t.duration_seconds,
                file_size_bytes=t.file_size_bytes,
                video_resolution=t.video_resolution,
                state=_value(t.state),
                outcome=outcome,
                matched_episode=t.matched_episode,
                is_extra=bool(t.is_extra),
                edition=t.edition,
                match_confidence=t.match_confidence,
                match_source=t.match_source,
                organized_to=t.organized_to,
                file_missing=_filed(t) and t.organized_to in gone,
                output_filename=t.output_filename,
                choice=TrackChoiceResponse(**track_choice(t)),
                ripped_before=[
                    TrackRipBefore(
                        job_id=r.job_id,
                        outcome=r.outcome,
                        filed_as=r.filed_as,
                        created_at=_iso(r.created_at),
                    )
                    for r in before
                ],
            )
        )

    earlier_rips: list[EarlierRipResponse] = []
    if by_job:
        rows = await session.execute(select(DiscJob).where(DiscJob.id.in_(list(by_job))))
        for other in sorted(rows.scalars().all(), key=lambda j: j.id or 0, reverse=True):
            counts = by_job[other.id or 0]
            earlier_rips.append(
                EarlierRipResponse(
                    job_id=other.id or 0,
                    created_at=_iso(other.created_at),
                    outcome=job_outcome(other.state, other.error_message),
                    title=other.tmdb_name or other.detected_title or other.volume_label,
                    matching_tracks=counts["matching"],
                    filed_tracks=counts["filed"],
                )
            )

    edit_rows = await session.execute(
        select(HistoryEdit)
        .where(HistoryEdit.job_id == job.id)
        .order_by(HistoryEdit.created_at.desc(), HistoryEdit.id.desc())
    )

    return HistoryDetailResponse(
        id=job.id or 0,
        volume_label=job.volume_label,
        content_type=_value(job.content_type),
        state=_value(job.state),
        outcome=job_outcome(job.state, job.error_message),
        detected_title=job.detected_title,
        tmdb_id=job.tmdb_id,
        tmdb_name=job.tmdb_name,
        tmdb_year=job.tmdb_year,
        detected_season=job.detected_season,
        disc_number=job.disc_number or 1,
        error_message=job.error_message,
        created_at=_iso(job.created_at),
        completed_at=_iso(job.completed_at),
        final_path=job.final_path,
        note=job.note,
        editable=job.state == JobState.COMPLETED and job.destination_mode != "in_place",
        identity=IdentityChoiceResponse(**identity_choice(job)),
        tracks=tracks,
        earlier_rips=earlier_rips,
        edits=[_edit_response(r) for r in edit_rows.scalars().all()],
    )


# ---------------------------------------------------------------------------
# Remove
# ---------------------------------------------------------------------------


async def _remove(session: AsyncSession, job_ids: list[int]) -> RemoveResponse:
    removed: list[int] = []
    refused: list[RemoveRefusal] = []
    now = datetime.now(UTC)
    for job_id in dict.fromkeys(job_ids):
        job = await session.get(DiscJob, job_id)
        if job is None:
            refused.append(RemoveRefusal(job_id=job_id, reason="No such disc"))
            continue
        if job.state not in TERMINAL_JOB_STATES:
            refused.append(
                RemoveRefusal(
                    job_id=job_id,
                    reason="Engram is still working on this disc, or it needs review.",
                )
            )
            continue
        job.history_removed_at = job.history_removed_at or now
        # Off the dashboard too: a removed record is gone from every list.
        job.cleared_at = job.cleared_at or now
        session.add(job)
        removed.append(job_id)
    await session.commit()
    return RemoveResponse(removed=removed, refused=refused)


@router.delete("/history/{job_id}", response_model=RemoveResponse)
async def remove_from_history(job_id: int, session: Session) -> RemoveResponse:
    """Remove one finished disc from History. Library files are never touched."""
    result = await _remove(session, [job_id])
    if result.refused and result.refused[0].reason == "No such disc":
        raise HTTPException(status_code=404, detail="Job not found")
    if result.refused:
        raise HTTPException(status_code=409, detail=result.refused[0].reason)
    return result


@router.post("/history/remove", response_model=RemoveResponse)
async def remove_many_from_history(body: RemoveRequest, session: Session) -> RemoveResponse:
    """Remove several finished discs from History. Library files are never touched."""
    return await _remove(session, body.job_ids)


# ---------------------------------------------------------------------------
# Edit after filing
# ---------------------------------------------------------------------------


@router.post("/history/{job_id}/edit/preview", response_model=EditPlanResponse)
async def preview_history_edit(
    body: EditRequest,
    job: Job,
    session: Session,
) -> EditPlanResponse:
    """What an edit would do: every file move (from, to), record change and problem.

    Changes nothing. Send the same request back to ``.../edit/apply`` with the
    plan's ``token``.
    """
    _require_editable(job)
    return _plan_response(await _make_plan(job, body, session))


def _change_key(change: he.RecordChange) -> str:
    return (
        "disc." + change.field
        if change.title_id is None
        else f"track.{change.title_id}.{change.field}"
    )


def _apply_changes(
    job: DiscJob,
    titles: dict[int, DiscTitle],
    plan: he.Plan,
    *,
    record_only: bool,
) -> tuple[dict, dict]:
    """Write the plan's record changes onto the rows. Returns (before, after) for the log."""
    from app.services.job_manager import _strip_review_flags

    before: dict[str, Any] = {}
    after: dict[str, Any] = {}
    if plan.kind == "identity":
        record_auto_identity(job)
        job.classification_source = "manual_correction"
    touched: set[int] = set()
    for change in plan.changes:
        target_value = change.after
        if change.field == "organized_to" and record_only and not Path(str(target_value)).exists():
            # The file was not moved and is not at the new path either: the record
            # keeps saying where Engram last put it.
            continue
        if change.title_id is None:
            setattr(job, change.field, target_value)
        else:
            title = titles.get(change.title_id)
            if title is None:
                continue
            if plan.kind == "track" and change.title_id not in touched:
                record_auto_choice(title)
            touched.add(change.title_id)
            setattr(title, change.field, target_value)
        before[_change_key(change)] = change.before
        after[_change_key(change)] = target_value

    if plan.kind == "track":
        for title_id in touched:
            title = titles[title_id]
            title.match_source = "user"
            title.match_confidence = 1.0
            title.match_details = _strip_review_flags(title.match_details)
    if not record_only and job.final_path:
        for move in plan.moves:
            if move.role != "media":
                continue
            if job.final_path == move.source:
                job.final_path = move.target
            elif job.final_path == str(Path(move.source).parent):
                job.final_path = str(Path(move.target).parent)
    return before, after


@router.post("/history/{job_id}/edit/apply", response_model=EditApplyResponse)
async def apply_history_edit(
    body: ApplyRequest,
    job_id: int,
    session: Session,
) -> EditApplyResponse:
    """Carry out exactly the previewed edit, all or nothing.

    The plan is made again and must match the previewed one (``token``); every
    move is checked again just before it runs. A failed move undoes the moves
    already made. Nothing is overwritten and no media is deleted.
    """
    async with _edit_locks[job_id]:
        job = await session.get(DiscJob, job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found")
        _require_editable(job)
        plan = await _make_plan(job, body.request, session)
        plan_out = _plan_response(plan)

        if plan.token != body.token:
            return EditApplyResponse(
                status="plan_changed",
                message="The library or the record changed since the preview. Check the "
                "new plan and confirm again.",
                plan=plan_out,
            )
        if not plan.can_apply(body.record_only):
            return EditApplyResponse(
                status="blocked",
                message=" ".join(p.message for p in plan.blocking) or "This edit can't be applied.",
                plan=plan_out,
            )

        roots = (await _roots()).all()
        moves = [] if body.record_only else list(plan.moves)
        try:
            done, created = await asyncio.to_thread(he.apply_moves, moves, roots)
        except he.MoveFailed as e:
            logger.warning("History edit of job %s failed: %s", sanitize_log_value(job_id), e)
            return EditApplyResponse(
                status="failed",
                message=str(e)
                + (
                    " Every file was put back."
                    if e.rolled_back
                    else " Some files could not be put back; see below."
                ),
                plan=plan_out,
                rolled_back=e.rolled_back,
                stuck=[
                    StuckMove(source=s["from"], target=s["to"], error=s["error"]) for s in e.stuck
                ],
            )

        titles = {t.id or 0: t for t in await _titles(session, job_id)}
        try:
            before, after = _apply_changes(job, titles, plan, record_only=body.record_only)
            edit = HistoryEdit(
                job_id=job_id,
                title_id=body.request.track.title_id if body.request.track else None,
                kind=plan.kind,
                summary=plan.summary,
                before_json=json.dumps(before, default=str),
                after_json=json.dumps(after, default=str),
                moves_json=json.dumps([asdict(m) for m in done]),
                record_only=body.record_only,
            )
            session.add(job)
            for title in titles.values():
                session.add(title)
            session.add(edit)
            await _correct_contributions(session, job, titles, plan)
            await session.commit()
            await session.refresh(edit)
        except Exception as e:  # noqa: BLE001 - every failure must put the files back
            await session.rollback()
            stuck = await asyncio.to_thread(he.undo_moves, done, created)
            logger.exception("Recording history edit of job %s failed", sanitize_log_value(job_id))
            return EditApplyResponse(
                status="failed",
                message=f"The files were moved but the record could not be saved ({e}). "
                + (
                    "Every file was put back."
                    if not stuck
                    else "Some files could not be put back; see below."
                ),
                plan=plan_out,
                rolled_back=not stuck,
                stuck=[
                    StuckMove(source=s["from"], target=s["to"], error=s["error"]) for s in stuck
                ],
            )

        removed = (
            await asyncio.to_thread(he.tidy_folders, plan.folders_to_tidy, roots) if done else []
        )
        await _broadcast(job)
        logger.info(
            "History edit of job %s applied: %s (%d file(s) moved)",
            sanitize_log_value(job_id),
            sanitize_log_value(plan.summary),
            len(done),
        )
        return EditApplyResponse(
            status="applied",
            message="Done." if done else "The record was updated. No files were moved.",
            plan=plan_out,
            moved=[MoveResponse(**asdict(m)) for m in done],
            folders_removed=removed,
            edit=_edit_response(edit),
        )


async def _correct_contributions(
    session: AsyncSession, job: DiscJob, titles: dict[int, DiscTitle], plan: he.Plan
) -> None:
    """Re-key a TV track's fingerprint contribution after a track edit (best-effort)."""
    if plan.kind != "track" or job.content_type != ContentType.TV:
        return
    from app.services.config_service import get_config
    from app.services.contribution_correction import ContributionCorrectionService, NewTarget

    cfg = await get_config()
    for title_id in {c.title_id for c in plan.changes if c.title_id is not None}:
        title = titles.get(title_id)
        if title is None:
            continue
        target = (
            NewTarget(kind="extra")
            if title.is_extra
            else NewTarget(kind="episode", episode_code=title.matched_episode)
        )
        await ContributionCorrectionService().correct_title_contribution(
            session,
            title,
            target,
            job=job,
            enable_contributions=cfg.enable_fingerprint_contributions,
            pseudonym=cfg.contribution_pseudonym,
        )


async def _broadcast(job: DiscJob) -> None:
    try:
        from app.api.websocket import manager as ws_manager

        await ws_manager.broadcast_job_update(
            job.id or 0,
            _value(job.state),
            content_type=_value(job.content_type),
            detected_title=job.detected_title,
            detected_season=job.detected_season,
        )
    except Exception:  # noqa: BLE001 - a missed live update must not fail the edit
        logger.debug("Broadcast after history edit failed", exc_info=True)
