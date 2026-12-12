"""One measurement taken while a disc rips (or its files are filed).

A row every few seconds: how fast the ripper is producing, how fast the disc
is read, how fast the staging disk is written, and the network in and out, so
the disc's page can draw the rip over time. A series that cannot be measured
on this host is None. Bounded per job: see ``app.services.rip_stats``.
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlmodel import Field, SQLModel


class RipSample(SQLModel, table=True):
    """A point on a rip's speed graph."""

    __tablename__ = "rip_samples"

    id: int | None = Field(default=None, primary_key=True)
    job_id: int = Field(foreign_key="disc_jobs.id", index=True)
    recorded_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    # Seconds since measuring began for this job (pauses between phases are
    # not counted, so the graph has no long empty stretch for matching).
    elapsed_s: float
    # "rip" while the disc is ripped, "organize" while its files are filed.
    phase: str = "rip"
    # The track being ripped at that moment, if one was.
    title_id: int | None = Field(default=None)
    # Bytes per second; None when not measurable here.
    rip_bps: float | None = Field(default=None)
    read_bps: float | None = Field(default=None)
    write_bps: float | None = Field(default=None)
    net_rx_bps: float | None = Field(default=None)
    net_tx_bps: float | None = Field(default=None)
    # The job's overall progress, 0-100.
    progress: float | None = Field(default=None)
