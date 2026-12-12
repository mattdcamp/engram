"""Rip statistics: a disc's speeds over time, measured while it rips.

Every ``INTERVAL_S`` seconds, while a job is ripping or its files are being
filed, one sample is taken per active job:

- ``rip_bps``: bytes per second the ripper produces (growth of the rip's
  output files, as reported by the rip's own progress monitor).
- ``read_bps``: bytes per second read from the job's optical drive, from the
  kernel's per-disk counters (Linux: ``/dev/sr0`` -> ``sr0``). None where the
  drive has no such counter (Windows, an image import).
- ``write_bps``: bytes per second written to the block device holding the
  staging folder. None when staging is on a network mount (NFS, SMB, ...) or
  on anything that is not a local block device (overlay, Windows).
- ``net_rx_bps`` / ``net_tx_bps``: bytes per second over the network, summed
  over the non-loopback, non-virtual interfaces this process can see.

Rates come from counter deltas between ticks; a negative delta (a counter
reset) or a missing counter is None, never a made-up figure.

**Safety.** Measuring must never be able to slow, break or fail a rip. The
sampler is its own asyncio task, apart from the rip; the rip only drops a few
numbers into a dict (``note_rip``) and the WebSocket layer reports state
changes (``observe_job_update``), both of which swallow every error. Counter
reads run in a worker thread; nothing spawns a subprocess. Samples are written
in small batches every ``FLUSH_EVERY_TICKS`` ticks. Any failure is logged at
debug and the sampler carries on, or stops; the rip is unaffected either way.

**Bounded.** At most ``MAX_SAMPLES`` rows per job. When a job passes the cap,
its stored samples are merged in pairs and the job's sampling stride doubles
(2 s, 4 s, 8 s, ...), so a long rip keeps the whole run at a coarser grain.
"""

from __future__ import annotations

import asyncio
import logging
import os
import random
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

logger = logging.getLogger(__name__)

INTERVAL_S = 2.0
MAX_SAMPLES = 1500
FLUSH_EVERY_TICKS = 5
STATE_CHECK_EVERY_TICKS = 15

# Job states measured, and the phase each is recorded as.
ACTIVE_PHASES = {"ripping": "rip", "organizing": "organize"}

RATE_FIELDS = ("rip_bps", "read_bps", "write_bps", "net_rx_bps", "net_tx_bps")

# Mount types with no local block-device counter behind them.
NETWORK_FSTYPES = frozenset(
    {
        "nfs",
        "nfs4",
        "cifs",
        "smb",
        "smb2",
        "smb3",
        "smbfs",
        "9p",
        "fuse.sshfs",
        "sshfs",
        "glusterfs",
        "ceph",
        "fuse.rclone",
        "davfs",
        "afs",
    }
)

# Interfaces that only carry traffic already counted on a real one (bridges,
# container veths, overlays) or never leave the host (loopback).
_VIRTUAL_NIC_PREFIXES = (
    "veth",
    "docker",
    "br-",
    "cni",
    "flannel",
    "cali",
    "virbr",
    "kube",
    "tunl",
    "vxlan",
    "weave",
    "cilium",
    "lxc",
)


# ---------------------------------------------------------------------------
# Pure helpers (tested without a server)
# ---------------------------------------------------------------------------


def rate(prev: float | None, cur: float | None, seconds: float) -> float | None:
    """Bytes per second between two counter readings, or None.

    None when either reading is missing, no time passed, or the counter went
    backwards (a reset or wrap): unknown, not a huge or negative figure.
    """
    if prev is None or cur is None or seconds <= 0:
        return None
    delta = cur - prev
    if delta < 0:
        return None
    return delta / seconds


def is_counted_nic(name: str) -> bool:
    """Whether an interface's traffic counts as this host's network use."""
    lowered = name.lower()
    if lowered == "lo" or (lowered.startswith("lo") and lowered[2:].isdigit()):
        return False
    if "loopback" in lowered:
        return False
    return not lowered.startswith(_VIRTUAL_NIC_PREFIXES)


@dataclass
class Counters:
    """One reading of the host's counters."""

    at: float
    # Per-disk (read_bytes, write_bytes), or None when unavailable.
    disk: dict[str, tuple[int, int]] | None = None
    # Summed (bytes_recv, bytes_sent) over counted interfaces, or None.
    net: tuple[int, int] | None = None


def read_counters() -> Counters:
    """Read disk and network counters. Blocking-safe; run it in a thread."""
    import psutil

    reading = Counters(at=time.monotonic())
    try:
        per_disk = psutil.disk_io_counters(perdisk=True) or {}
        reading.disk = {name: (c.read_bytes, c.write_bytes) for name, c in per_disk.items()}
    except Exception:
        logger.debug("rip stats: disk counters unavailable", exc_info=True)
    try:
        per_nic = psutil.net_io_counters(pernic=True) or {}
        rx = tx = 0
        for name, c in per_nic.items():
            if is_counted_nic(name):
                rx += c.bytes_recv
                tx += c.bytes_sent
        reading.net = (rx, tx)
    except Exception:
        logger.debug("rip stats: network counters unavailable", exc_info=True)
    if reading.net is not None and _in_container():
        # In a container, a volume the host mounted over NFS (a Kubernetes or
        # Docker NFS volume) is carried by the host's kernel, not this network
        # namespace, so the interfaces above never see it. For a rip staged on
        # a NAS that traffic IS the network use, so it is added here.
        try:
            with open(MOUNTSTATS_PATH, encoding="utf-8", errors="replace") as handle:
                nfs_rx, nfs_tx = nfs_server_bytes(handle.read())
            reading.net = (reading.net[0] + nfs_rx, reading.net[1] + nfs_tx)
        except Exception:
            logger.debug("rip stats: NFS counters unavailable", exc_info=True)
    return reading


MOUNTSTATS_PATH = "/proc/self/mountstats"


def _in_container() -> bool:
    """Whether this process has its own network namespace beside host-mounted volumes.

    With host networking the NFS traffic is already on the interfaces and would
    be counted twice; that setup is rare and only overstates the network line.
    """
    return bool(os.environ.get("KUBERNETES_SERVICE_HOST")) or os.path.exists("/.dockerenv")


def nfs_server_bytes(mountstats: str) -> tuple[int, int]:
    """Bytes (read from, written to) NFS servers, summed over every NFS mount.

    Parses ``/proc/self/mountstats``. Each NFS mount has a ``bytes:`` line of
    eight counters; the fifth and sixth are what went over the wire
    (``serverreadbytes``, ``serverwritebytes``). The same export mounted twice
    shares one set of counters, so each device is counted once.
    """
    read = written = 0
    seen: set[str] = set()
    device: str | None = None
    for line in mountstats.splitlines():
        text = line.strip()
        if text.startswith("device "):
            parts = text.split()
            is_nfs = "fstype" in parts and parts[parts.index("fstype") + 1].startswith("nfs")
            device = parts[1] if is_nfs and len(parts) > 1 else None
        elif text.startswith("bytes:") and device is not None and device not in seen:
            fields = text.split()[1:]
            if len(fields) >= 6:
                seen.add(device)
                read += int(fields[4])
                written += int(fields[5])
    return read, written


def optical_device_name(drive_id: str | None) -> str | None:
    """The per-disk counter name for a drive (``/dev/sr0`` -> ``sr0``), or None."""
    if not drive_id or not drive_id.startswith("/dev/"):
        return None
    return os.path.basename(os.path.realpath(drive_id)) or None


def staging_device_name(path: str | None, partitions: Sequence[Any] | None = None) -> str | None:
    """The per-disk counter name of the local block device holding *path*.

    None for a network mount or anything not backed by ``/dev/...`` (overlay,
    tmpfs, Windows drive letters). *partitions* is ``psutil.disk_partitions``
    output, injectable for tests; ``all=True`` so a network mount is seen and
    refused rather than matched to the root disk beneath it.
    """
    if not path:
        return None
    if partitions is None:
        import psutil

        partitions = psutil.disk_partitions(all=True)
    target = os.path.realpath(path)
    best = None
    for part in partitions:
        mount = part.mountpoint
        if not mount:
            continue
        prefix = mount if mount.endswith(os.sep) else mount + os.sep
        if (target == mount or target.startswith(prefix)) and (
            best is None or len(mount) > len(best.mountpoint)
        ):
            best = part
    if best is None:
        return None
    if (best.fstype or "").lower() in NETWORK_FSTYPES:
        return None
    device = best.device or ""
    if not device.startswith("/dev/"):
        return None
    return os.path.basename(os.path.realpath(device)) or None


def _mean(values: Iterable[float | None]) -> float | None:
    known = [v for v in values if v is not None]
    return sum(known) / len(known) if known else None


def merge_pairs(samples: list[dict]) -> list[dict]:
    """Halve a series: each pair becomes one sample.

    Rates are averaged over the pair (ignoring unknowns); time, progress, track
    and phase are the later sample's, so the merged sample still marks the end
    of the stretch it covers. An odd last sample is kept as it is.
    """
    merged: list[dict] = []
    for i in range(0, len(samples), 2):
        pair = samples[i : i + 2]
        last = dict(pair[-1])
        for name in RATE_FIELDS:
            last[name] = _mean(s.get(name) for s in pair)
        merged.append(last)
    return merged


def summarize(values: Sequence[float | None]) -> dict[str, float | None]:
    """Average and peak of a series, ignoring unknowns."""
    known = [v for v in values if v is not None]
    if not known:
        return {"average": None, "peak": None}
    return {"average": sum(known) / len(known), "peak": max(known)}


def spans(elapsed: Sequence[float], keys: Sequence[Any]) -> list[tuple[Any, float, float]]:
    """Runs of equal keys as (key, start, end); None keys are gaps.

    A sample marks the end of the stretch it covers, so a run starts where the
    sample before it ended (or at its own time for the first sample).
    """
    out: list[tuple[Any, float, float]] = []
    for i, key in enumerate(keys):
        if key is None:
            continue
        start = elapsed[i - 1] if i > 0 else elapsed[i]
        if out and out[-1][0] == key and i > 0 and keys[i - 1] == key:
            out[-1] = (key, out[-1][1], elapsed[i])
        else:
            out.append((key, start, elapsed[i]))
    return out


def simulated_rates(phase: str, rip_bps: float | None) -> dict[str, float | None]:
    """SIMULATION ONLY: plausible disc/disk/network figures for a simulated rip.

    The simulated rip has no drive and writes no files, so these are invented
    around its synthetic rip speed purely so the graph can be seen in DEBUG
    mode. Never used for a real job.
    """
    if phase == "organize":
        return {
            "read_bps": random.uniform(90e6, 140e6),
            "write_bps": None,
            "net_rx_bps": random.uniform(0.2e6, 0.6e6),
            "net_tx_bps": random.uniform(85e6, 112e6),
        }
    base = rip_bps or 0.0
    return {
        "read_bps": base * random.uniform(1.0, 1.08),
        "write_bps": base * random.uniform(0.9, 1.1),
        "net_rx_bps": random.uniform(20e3, 250e3),
        "net_tx_bps": random.uniform(10e3, 120e3),
    }


# ---------------------------------------------------------------------------
# The sampler
# ---------------------------------------------------------------------------


@dataclass
class _Session:
    """Measuring one job through one phase."""

    job_id: int
    phase: str
    loaded: bool = False
    ended: bool = False
    simulated: bool = False
    t0: float | None = None
    base_elapsed: float = 0.0
    read_dev: str | None = None
    write_dev: str | None = None
    prev: Counters | None = None
    prev_bytes: float | None = None
    bytes_done: float | None = None
    progress: float | None = None
    title_id: int | None = None
    title_index: int | None = None
    last_at: float | None = None
    bucket: list[dict] = field(default_factory=list)


class RipStatsSampler:
    """One background task measuring every job that is ripping or filing."""

    def __init__(
        self,
        *,
        interval: float = INTERVAL_S,
        max_samples: int = MAX_SAMPLES,
        reader: Callable[[], Counters] = read_counters,
    ) -> None:
        self.interval = interval
        self.max_samples = max_samples
        self._reader = reader
        self._sessions: dict[int, _Session] = {}
        self._ending: list[_Session] = []
        self._pending: list[dict] = []
        self._strides: dict[int, int] = {}
        self._stored: dict[int, int] = {}
        self._last_elapsed: dict[int, float] = {}
        self._task: asyncio.Task | None = None
        self._sends: set[asyncio.Task] = set()
        self._ticks = 0

    # --- What the rip and the WebSocket layer call (never raise) -------------

    def observe_job_update(
        self, job_id: int, state: str | None, progress: float | None = None
    ) -> None:
        """A job's state or progress as broadcast: start or end measuring it."""
        try:
            if state is None:
                session = self._sessions.get(job_id)
                if session is not None and session.phase == "organize" and progress is not None:
                    session.progress = float(progress)
                return
            phase = ACTIVE_PHASES.get(str(state))
            current = self._sessions.get(job_id)
            if phase is None:
                if current is not None:
                    self._end(current)
                return
            if current is None or current.phase != phase:
                self._begin(job_id, phase)
            if phase == "organize" and progress is not None:
                self._sessions[job_id].progress = float(progress)
        except Exception:
            logger.debug("rip stats: observe failed", exc_info=True)

    def note_rip(
        self,
        job_id: int,
        bytes_done: float | None,
        progress: float | None = None,
        title_id: int | None = None,
        title_index: int | None = None,
        *,
        simulated: bool = False,
    ) -> None:
        """The rip's latest figures: bytes written so far, progress, current track."""
        try:
            session = self._sessions.get(job_id)
            if session is None or session.phase != "rip":
                session = self._begin(job_id, "rip")
            session.bytes_done = bytes_done
            if progress is not None:
                session.progress = float(progress)
            if title_id is not None:
                session.title_id = title_id
                session.title_index = title_index
            if simulated:
                session.simulated = True
        except Exception:
            logger.debug("rip stats: note failed", exc_info=True)

    def forget(self) -> None:
        """Drop everything in memory (every job row was just deleted).

        SQLite hands a deleted job's id to the next job, so nothing measured for
        the old one may be written under it.
        """
        self._sessions.clear()
        self._ending.clear()
        self._pending.clear()
        self._strides.clear()
        self._stored.clear()
        self._last_elapsed.clear()

    def unsaved(self, job_id: int) -> list[dict]:
        """This job's samples measured but not yet written, oldest first."""
        return [dict(s) for s in self._pending if s["job_id"] == job_id]

    def interval_for(self, job_id: int) -> float:
        """Seconds between this job's stored samples."""
        return self.interval * self._strides.get(job_id, 1)

    # --- Lifecycle ------------------------------------------------------------

    def _begin(self, job_id: int, phase: str) -> _Session:
        current = self._sessions.get(job_id)
        if current is not None:
            self._end(current)
        session = _Session(job_id=job_id, phase=phase)
        self._sessions[job_id] = session
        self._ensure_task()
        return session

    def _end(self, session: _Session) -> None:
        session.ended = True
        if self._sessions.get(session.job_id) is session:
            del self._sessions[session.job_id]
        self._ending.append(session)
        self._ensure_task()

    def _ensure_task(self) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = self._task
        if task is not None and not task.done() and task.get_loop() is loop:
            return
        self._task = loop.create_task(self._run(), name="rip_stats_sampler")

    async def _run(self) -> None:
        try:
            while self._sessions or self._ending or self._pending:
                await asyncio.sleep(self.interval)
                try:
                    await self.tick()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.debug("rip stats: tick failed", exc_info=True)
        except asyncio.CancelledError:
            pass
        finally:
            if self._task is asyncio.current_task():
                self._task = None

    async def stop(self) -> None:
        """Stop the task (tests, shutdown); unsaved samples are written first."""
        task = self._task
        if task is not None:
            task.cancel()
            try:
                await task
            except BaseException:  # noqa: BLE001 - shutting down, nothing to report
                pass
        try:
            await self._flush()
        except Exception:
            logger.debug("rip stats: final flush failed", exc_info=True)

    # --- One tick ------------------------------------------------------------

    async def tick(self) -> None:
        """Measure every active job once; write samples every few ticks."""
        self._ticks += 1
        for session in self._ending:
            try:
                self._emit(session, final=True)
            except Exception:
                logger.debug("rip stats: closing a session failed", exc_info=True)
        flush_now = bool(self._ending)
        self._ending = []

        if self._sessions:
            try:
                counters = await asyncio.to_thread(self._reader)
            except Exception:
                logger.debug("rip stats: counter read failed", exc_info=True)
                counters = Counters(at=time.monotonic())
            for session in list(self._sessions.values()):
                try:
                    await self._measure(session, counters)
                except Exception:
                    logger.debug(f"rip stats: measuring job {session.job_id} failed", exc_info=True)

        if self._sessions and self._ticks % STATE_CHECK_EVERY_TICKS == 0:
            await self._end_finished_jobs()
            flush_now = flush_now or bool(self._ending)
        if flush_now or self._ticks % FLUSH_EVERY_TICKS == 0:
            await self._flush()

    async def _load(self, session: _Session) -> None:
        """What a new session needs from the DB and the OS, once."""
        from sqlalchemy import func, select

        from app import database
        from app.models.disc_job import DiscJob
        from app.models.rip_sample import RipSample

        drive_id = staging_path = None
        stored = 0
        last_elapsed = None
        async with database.async_session() as db:
            job = await db.get(DiscJob, session.job_id)
            if job is not None:
                drive_id, staging_path = job.drive_id, job.staging_path
            row = (
                await db.execute(
                    select(func.count(RipSample.id), func.max(RipSample.elapsed_s)).where(
                        RipSample.job_id == session.job_id
                    )
                )
            ).one()
            stored, last_elapsed = int(row[0] or 0), row[1]
            if session.job_id not in self._strides and stored >= 2:
                last_two = (
                    (
                        await db.execute(
                            select(RipSample.elapsed_s)
                            .where(RipSample.job_id == session.job_id)
                            .order_by(RipSample.elapsed_s.desc())
                            .limit(2)
                        )
                    )
                    .scalars()
                    .all()
                )
                gap = last_two[0] - last_two[1]
                stride = 1
                while stride * self.interval * 1.5 < gap and stride < 1024:
                    stride *= 2
                self._strides[session.job_id] = stride
        self._stored[session.job_id] = max(self._stored.get(session.job_id, 0), stored)
        known_last = max(
            [v for v in (last_elapsed, self._last_elapsed.get(session.job_id)) if v is not None],
            default=None,
        )
        if known_last is not None:
            session.base_elapsed = known_last + self.interval_for(session.job_id)

        def resolve() -> tuple[str | None, str | None]:
            read_dev = write_dev = None
            try:
                read_dev = optical_device_name(drive_id)
            except Exception:
                logger.debug("rip stats: drive device lookup failed", exc_info=True)
            try:
                write_dev = staging_device_name(staging_path)
            except Exception:
                logger.debug("rip stats: staging device lookup failed", exc_info=True)
            return read_dev, write_dev

        session.read_dev, session.write_dev = await asyncio.to_thread(resolve)

    async def _measure(self, session: _Session, counters: Counters) -> None:
        if not session.loaded:
            session.loaded = True
            try:
                await self._load(session)
            finally:
                # The first reading is the baseline the next one is measured
                # from (also when the lookups failed: the rip figure still counts).
                session.prev = counters
                session.prev_bytes = session.bytes_done
                session.t0 = counters.at
            return
        prev = session.prev
        if prev is None:
            session.prev = counters
            return
        seconds = counters.at - prev.at
        point: dict[str, float | None] = dict.fromkeys(RATE_FIELDS)
        if session.phase == "rip":
            point["rip_bps"] = rate(session.prev_bytes, session.bytes_done, seconds)
        if session.simulated:
            point.update(simulated_rates(session.phase, point["rip_bps"]))
        else:
            point["read_bps"] = self._disk_rate(prev, counters, session.read_dev, 0, seconds)
            point["write_bps"] = self._disk_rate(prev, counters, session.write_dev, 1, seconds)
            if prev.net is not None and counters.net is not None:
                point["net_rx_bps"] = rate(prev.net[0], counters.net[0], seconds)
                point["net_tx_bps"] = rate(prev.net[1], counters.net[1], seconds)
        session.prev = counters
        session.prev_bytes = session.bytes_done
        session.last_at = counters.at
        session.bucket.append(point)
        if len(session.bucket) >= self._strides.get(session.job_id, 1):
            self._emit(session)

    @staticmethod
    def _disk_rate(
        prev: Counters, cur: Counters, device: str | None, which: int, seconds: float
    ) -> float | None:
        if device is None or prev.disk is None or cur.disk is None:
            return None
        before, after = prev.disk.get(device), cur.disk.get(device)
        if before is None or after is None:
            return None
        return rate(before[which], after[which], seconds)

    def _emit(self, session: _Session, *, final: bool = False) -> None:
        """Turn the session's bucket into one sample: queued for the DB, and broadcast."""
        if not session.bucket or session.t0 is None or session.last_at is None:
            return
        sample = {
            "job_id": session.job_id,
            "elapsed_s": round(session.base_elapsed + (session.last_at - session.t0), 1),
            "phase": session.phase,
            "title_id": session.title_id if session.phase == "rip" else None,
            "progress": session.progress,
        }
        for name in RATE_FIELDS:
            sample[name] = _mean(p[name] for p in session.bucket)
        session.bucket = []
        self._last_elapsed[session.job_id] = sample["elapsed_s"]
        self._pending.append(sample)
        self._broadcast(
            {
                "type": "rip_sample",
                "job_id": session.job_id,
                "interval_s": self.interval_for(session.job_id),
                "title_index": session.title_index if session.phase == "rip" else None,
                **{k: v for k, v in sample.items() if k != "job_id"},
            }
        )

    def _broadcast(self, message: dict) -> None:
        async def send() -> None:
            try:
                from app.api.websocket import manager

                await manager.broadcast(message)
            except Exception:
                logger.debug("rip stats: broadcast failed", exc_info=True)

        try:
            task = asyncio.get_running_loop().create_task(send())
            self._sends.add(task)
            task.add_done_callback(self._sends.discard)
        except Exception:
            logger.debug("rip stats: could not schedule broadcast", exc_info=True)

    async def _end_finished_jobs(self) -> None:
        """Safety net: stop measuring a job whose state moved on without a broadcast."""
        from sqlalchemy import select

        from app import database
        from app.models.disc_job import DiscJob

        ids = list(self._sessions)
        try:
            async with database.async_session() as db:
                rows = (
                    await db.execute(select(DiscJob.id, DiscJob.state).where(DiscJob.id.in_(ids)))
                ).all()
        except Exception:
            logger.debug("rip stats: state check failed", exc_info=True)
            return
        states = {job_id: str(getattr(state, "value", state)) for job_id, state in rows}
        for job_id in ids:
            session = self._sessions.get(job_id)
            if session is None:
                continue
            if ACTIVE_PHASES.get(states.get(job_id, "")) != session.phase:
                self._end(session)

    async def _flush(self) -> None:
        """Write queued samples in one transaction, then thin any job past the cap."""
        if not self._pending:
            return
        from sqlalchemy import select

        from app import database
        from app.models.disc_job import DiscJob
        from app.models.rip_sample import RipSample

        # Kept in the queue until written, so the stats endpoint (which adds
        # unsaved samples) never misses the batch in flight.
        batch = list(self._pending)
        try:
            job_ids = {s["job_id"] for s in batch}
            try:
                async with database.async_session() as db:
                    existing = set(
                        (await db.execute(select(DiscJob.id).where(DiscJob.id.in_(job_ids))))
                        .scalars()
                        .all()
                    )
                    now = datetime.now(UTC)
                    rows = [
                        RipSample(recorded_at=now, **s) for s in batch if s["job_id"] in existing
                    ]
                    db.add_all(rows)
                    await db.commit()
            finally:
                # Written or not, a batch is tried once: a broken database must
                # not grow the queue without bound.
                taken = {id(s) for s in batch}
                self._pending = [s for s in self._pending if id(s) not in taken]
            for row in rows:
                self._stored[row.job_id] = self._stored.get(row.job_id, 0) + 1
            for job_id in existing:
                if self._stored.get(job_id, 0) > self.max_samples:
                    await self._thin(job_id)
        except Exception:
            logger.debug("rip stats: writing samples failed", exc_info=True)

    async def _thin(self, job_id: int) -> None:
        """Merge a job's stored samples in pairs and double its stride."""
        from sqlalchemy import delete, select

        from app import database
        from app.models.rip_sample import RipSample

        columns = ("elapsed_s", "phase", "title_id", "progress", "recorded_at", *RATE_FIELDS)
        async with database.async_session() as db:
            rows = (
                (
                    await db.execute(
                        select(RipSample)
                        .where(RipSample.job_id == job_id)
                        .order_by(RipSample.elapsed_s, RipSample.id)
                    )
                )
                .scalars()
                .all()
            )
            samples = [{c: getattr(r, c) for c in columns} for r in rows]
            merged = merge_pairs(samples)
            await db.execute(delete(RipSample).where(RipSample.job_id == job_id))
            db.add_all(RipSample(job_id=job_id, **s) for s in merged)
            await db.commit()
        self._stored[job_id] = len(merged)
        self._strides[job_id] = self._strides.get(job_id, 1) * 2
        self._broadcast({"type": "rip_stats_reset", "job_id": job_id})


async def delete_samples(session, job_ids: Iterable[int] | None = None) -> None:
    """Delete rip samples with their jobs (all of them when *job_ids* is None)."""
    from sqlalchemy import delete

    from app.models.rip_sample import RipSample

    statement = delete(RipSample)
    if job_ids is not None:
        statement = statement.where(RipSample.job_id.in_(list(job_ids)))
    await session.execute(statement)


rip_stats = RipStatsSampler()
