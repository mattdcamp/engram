"""Rip statistics for v2: a disc's speeds over time.

``GET /api/jobs/{job_id}/stats`` returns what ``app.services.rip_stats``
measured, in columns (one array per series) so a long rip stays compact. It
works while the job runs (new samples then arrive over the WebSocket as
``rip_sample`` messages) and after it finished, when it never changes again.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.api.routes import get_job_or_404
from app.database import get_session
from app.models.disc_job import TERMINAL_JOB_STATES, DiscJob, DiscTitle
from app.models.rip_sample import RipSample
from app.services.rip_stats import RATE_FIELDS, rip_stats, spans, summarize

router = APIRouter(prefix="/api", tags=["v2"])


class SeriesSummary(BaseModel):
    """Average and peak of one series in bytes per second (None: never measured)."""

    average: float | None
    peak: float | None


class RipStatsSummary(BaseModel):
    """The whole run at a glance."""

    duration_s: float
    rip_bps: SeriesSummary
    read_bps: SeriesSummary
    write_bps: SeriesSummary
    net_rx_bps: SeriesSummary
    net_tx_bps: SeriesSummary


class RipTrackSpan(BaseModel):
    """Where one track's rip starts and ends on the time axis."""

    title_id: int
    title_index: int | None
    start_s: float
    end_s: float


class RipPhaseSpan(BaseModel):
    """A stretch of one phase: ``rip`` or ``organize`` (filing into the library)."""

    phase: str
    start_s: float
    end_s: float


class RipStatsResponse(BaseModel):
    """A rip's measurements as columns: index ``i`` of every array is one sample.

    Rates are bytes per second; a None is a moment (or a whole series) that
    could not be measured on this host. ``live`` is true while the job can
    still add samples.
    """

    job_id: int
    live: bool
    interval_s: float
    elapsed_s: list[float]
    rip_bps: list[float | None]
    read_bps: list[float | None]
    write_bps: list[float | None]
    net_rx_bps: list[float | None]
    net_tx_bps: list[float | None]
    progress: list[float | None]
    tracks: list[RipTrackSpan]
    phases: list[RipPhaseSpan]
    summary: RipStatsSummary


def _whole(value: float | None) -> float | None:
    return None if value is None else float(round(value))


@router.get("/jobs/{job_id}/stats", response_model=RipStatsResponse)
async def get_rip_stats(
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> RipStatsResponse:
    """A disc's rip speed, drive read, staging write and network over time."""
    stored = (
        (
            await session.execute(
                select(RipSample)
                .where(RipSample.job_id == job.id)
                .order_by(RipSample.elapsed_s, RipSample.id)
            )
        )
        .scalars()
        .all()
    )
    fields = ("elapsed_s", "phase", "title_id", "progress", *RATE_FIELDS)
    rows = [{f: getattr(r, f) for f in fields} for r in stored]
    # Samples measured but not yet written (they are written every few
    # seconds): included, so a page opened mid-rip has no gap before the
    # samples the WebSocket brings next.
    last = rows[-1]["elapsed_s"] if rows else float("-inf")
    rows += [s for s in rip_stats.unsaved(job.id) if s["elapsed_s"] > last]

    elapsed = [round(r["elapsed_s"], 1) for r in rows]
    columns = {name: [_whole(r[name]) for r in rows] for name in RATE_FIELDS}

    title_ids = [r["title_id"] for r in rows]
    indexes: dict[int, int] = {}
    wanted = {t for t in title_ids if t is not None}
    if wanted:
        found = await session.execute(
            select(DiscTitle.id, DiscTitle.title_index).where(DiscTitle.id.in_(wanted))
        )
        indexes = dict(found.all())

    return RipStatsResponse(
        job_id=job.id,
        live=job.state not in TERMINAL_JOB_STATES,
        interval_s=rip_stats.interval_for(job.id),
        elapsed_s=elapsed,
        progress=[None if r["progress"] is None else round(r["progress"], 1) for r in rows],
        tracks=[
            RipTrackSpan(title_id=t, title_index=indexes.get(t), start_s=a, end_s=b)
            for t, a, b in spans(elapsed, title_ids)
        ],
        phases=[
            RipPhaseSpan(phase=p, start_s=a, end_s=b)
            for p, a, b in spans(elapsed, [r["phase"] for r in rows])
        ],
        summary=RipStatsSummary(
            duration_s=elapsed[-1] if elapsed else 0.0,
            **{
                name: SeriesSummary(**{k: _whole(v) for k, v in summarize(columns[name]).items()})
                for name in RATE_FIELDS
            },
        ),
        **columns,
    )
