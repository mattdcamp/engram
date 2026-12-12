"""Rip statistics: the rate maths, the sampler, its safety, and the endpoint."""

from __future__ import annotations

import os
from types import SimpleNamespace

import pytest
from sqlmodel import select

from app.api.guards import require_debug
from app.api.websocket import manager as ws_manager
from app.main import app
from app.models import DiscJob, RipSample
from app.models.disc_job import JobState
from app.services import rip_stats as rs
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_history_routes import (
    _job,
    _title,
    client,  # noqa: F401 (pytest fixture)
)

# ---------------------------------------------------------------------------
# Rates from counter deltas
# ---------------------------------------------------------------------------


class TestRate:
    def test_bytes_per_second(self):
        assert rs.rate(1_000, 21_000, 2.0) == 10_000

    def test_unknown_reading_is_none(self):
        assert rs.rate(None, 5, 2.0) is None
        assert rs.rate(5, None, 2.0) is None

    def test_a_counter_reset_is_unknown_not_huge(self):
        assert rs.rate(9_000_000, 100, 2.0) is None

    def test_no_time_passed(self):
        assert rs.rate(1, 2, 0) is None

    def test_loopback_and_virtual_interfaces_do_not_count(self):
        assert not rs.is_counted_nic("lo")
        assert not rs.is_counted_nic("lo0")
        assert not rs.is_counted_nic("Loopback Pseudo-Interface 1")
        assert not rs.is_counted_nic("veth12ab")
        assert not rs.is_counted_nic("docker0")
        assert rs.is_counted_nic("eth0")
        assert rs.is_counted_nic("enp3s0")
        assert rs.is_counted_nic("Ethernet")


class TestDevices:
    def test_optical_drive(self):
        assert rs.optical_device_name("/dev/sr0") == "sr0"
        assert rs.optical_device_name("D:") is None
        assert rs.optical_device_name(None) is None

    def _parts(self, root, fstype, device):
        return [
            SimpleNamespace(mountpoint=os.sep, fstype="ext4", device="/dev/sda1"),
            SimpleNamespace(mountpoint=str(root), fstype=fstype, device=device),
        ]

    def test_local_staging_disk(self, tmp_path):
        root = tmp_path.resolve()
        parts = self._parts(root, "ext4", "/dev/nvme0n1p2")
        assert rs.staging_device_name(str(root / "staging"), parts) == "nvme0n1p2"

    def test_network_staging_has_no_counter(self, tmp_path):
        root = tmp_path.resolve()
        parts = self._parts(root, "nfs4", "nas:/export/staging")
        # Not the root disk beneath the mount: a network mount is refused.
        assert rs.staging_device_name(str(root / "staging"), parts) is None

    def test_overlay_has_no_counter(self, tmp_path):
        root = tmp_path.resolve()
        assert rs.staging_device_name(str(root), self._parts(root, "overlay", "overlay")) is None


class TestShapes:
    def test_merge_pairs_averages_rates_and_keeps_the_later_point(self):
        samples = [
            {"elapsed_s": 2, "rip_bps": 10, "read_bps": None, "progress": 1, "title_id": 1},
            {"elapsed_s": 4, "rip_bps": 30, "read_bps": 8, "progress": 2, "title_id": 2},
            {"elapsed_s": 6, "rip_bps": 50, "read_bps": None, "progress": 3, "title_id": 2},
        ]
        merged = rs.merge_pairs(samples)
        assert len(merged) == 2
        assert merged[0]["elapsed_s"] == 4
        assert merged[0]["rip_bps"] == 20
        assert merged[0]["read_bps"] == 8
        assert merged[0]["write_bps"] is None
        assert merged[0]["title_id"] == 2
        assert merged[1]["rip_bps"] == 50

    def test_summary_ignores_unknowns(self):
        assert rs.summarize([None, 2, 4, None]) == {"average": 3, "peak": 4}
        assert rs.summarize([None, None]) == {"average": None, "peak": None}

    def test_spans(self):
        elapsed = [2, 4, 6, 8, 10]
        assert rs.spans(elapsed, [1, 1, 2, None, 2]) == [(1, 2, 4), (2, 4, 6), (2, 8, 10)]


# ---------------------------------------------------------------------------
# The sampler
# ---------------------------------------------------------------------------


class FakeHost:
    """Counters that grow by a fixed amount per two-second tick."""

    def __init__(self):
        self.t = 100.0
        self.sr0 = 0
        self.rx = 0
        self.tx = 0
        self.fail = False

    def __call__(self) -> rs.Counters:
        if self.fail:
            raise OSError("no counters here")
        self.t += 2.0
        self.sr0 += 40_000_000
        self.rx += 2_000
        self.tx += 200_000_000
        return rs.Counters(
            at=self.t,
            disk={"sr0": (self.sr0, 0), "sda": (0, 0)},
            net=(self.rx, self.tx),
        )


@pytest.fixture
def broadcasts(monkeypatch):
    sent: list[dict] = []

    async def fake_broadcast(message):
        sent.append(message)

    monkeypatch.setattr(ws_manager, "broadcast", fake_broadcast)
    return sent


async def _samples(job_id: int) -> list[RipSample]:
    async with _unit_session_factory() as db:
        rows = await db.execute(
            select(RipSample).where(RipSample.job_id == job_id).order_by(RipSample.elapsed_s)
        )
        return list(rows.scalars().all())


async def _rip(sampler, host, job_id, ticks, *, title_id=None, per_tick=30_000_000):
    done = 0
    for _ in range(ticks):
        done += per_tick
        sampler.note_rip(job_id, done, 50.0, title_id=title_id, title_index=3)
        await sampler.tick()


@pytest.mark.asyncio
class TestSampler:
    async def test_measures_a_rip(self, broadcasts):
        job = await _job(state=JobState.RIPPING, drive_id="/dev/sr0", staging_path=None)
        title = await _title(job.id, title_index=3)
        host = FakeHost()
        sampler = rs.RipStatsSampler(reader=host)
        sampler.observe_job_update(job.id, "ripping")

        await _rip(sampler, host, job.id, 4, title_id=title.id)
        sampler.observe_job_update(job.id, "matching")
        await sampler.tick()

        rows = await _samples(job.id)
        # The first tick is the baseline; each later tick is a sample.
        assert len(rows) == 3
        first = rows[0]
        assert first.phase == "rip"
        assert first.title_id == title.id
        assert first.rip_bps == pytest.approx(15_000_000)
        assert first.read_bps == pytest.approx(20_000_000)
        # Staging on no local block device: no write counter.
        assert first.write_bps is None
        assert first.net_rx_bps == pytest.approx(1_000)
        assert first.net_tx_bps == pytest.approx(100_000_000)
        assert [r.elapsed_s for r in rows] == [2.0, 4.0, 6.0]
        live = [m for m in broadcasts if m["type"] == "rip_sample"]
        assert len(live) == 3
        assert live[0]["job_id"] == job.id
        assert live[0]["title_index"] == 3
        # Ended with the phase: nothing left to measure.
        assert not sampler._sessions

    async def test_filing_continues_the_time_axis(self, broadcasts):
        job = await _job(state=JobState.RIPPING, drive_id="/dev/sr0")
        host = FakeHost()
        sampler = rs.RipStatsSampler(reader=host)
        sampler.observe_job_update(job.id, "ripping")
        await _rip(sampler, host, job.id, 3)
        sampler.observe_job_update(job.id, "organizing")
        for _ in range(3):
            await sampler.tick()
        sampler.observe_job_update(job.id, "completed")
        await sampler.tick()

        rows = await _samples(job.id)
        phases = [r.phase for r in rows]
        assert phases == ["rip", "rip", "organize", "organize"]
        elapsed = [r.elapsed_s for r in rows]
        assert elapsed == sorted(elapsed)
        assert rows[-1].rip_bps is None
        assert rows[-1].net_tx_bps == pytest.approx(100_000_000)

    async def test_thins_at_the_cap(self, broadcasts):
        job = await _job(state=JobState.RIPPING, drive_id="/dev/sr0")
        host = FakeHost()
        sampler = rs.RipStatsSampler(reader=host, max_samples=8)
        sampler.observe_job_update(job.id, "ripping")
        await _rip(sampler, host, job.id, 41)
        sampler.observe_job_update(job.id, "completed")
        await sampler.tick()

        rows = await _samples(job.id)
        assert 0 < len(rows) <= 8
        # The whole run is still covered, at a coarser grain.
        assert rows[-1].elapsed_s == pytest.approx(80.0)
        assert sampler.interval_for(job.id) > rs.INTERVAL_S
        assert any(m["type"] == "rip_stats_reset" for m in broadcasts)

    async def test_failing_counters_never_raise(self, broadcasts):
        job = await _job(state=JobState.RIPPING, drive_id="/dev/sr0")
        host = FakeHost()
        host.fail = True
        sampler = rs.RipStatsSampler(reader=host)
        sampler.observe_job_update(job.id, "ripping")
        await _rip(sampler, host, job.id, 3)
        sampler.observe_job_update(job.id, "completed")
        await sampler.tick()
        rows = await _samples(job.id)
        # The rip's own figure is still measured; the host's are unknown.
        assert rows and all(r.read_bps is None and r.net_tx_bps is None for r in rows)

    async def test_a_broken_database_never_raises(self, broadcasts, monkeypatch):
        job = await _job(state=JobState.RIPPING, drive_id="/dev/sr0")
        sampler = rs.RipStatsSampler(reader=FakeHost())

        def broken():
            raise RuntimeError("database is locked")

        import app.database as db_mod

        monkeypatch.setattr(db_mod, "async_session", broken)
        sampler.observe_job_update(job.id, "ripping")
        await _rip(sampler, None, job.id, 6)
        sampler.observe_job_update(job.id, "failed")
        await sampler.tick()  # no exception

    async def test_entry_points_swallow_errors(self, monkeypatch):
        sampler = rs.RipStatsSampler(reader=FakeHost())

        def boom(*a, **k):
            raise RuntimeError("bug")

        monkeypatch.setattr(sampler, "_begin", boom)
        sampler.note_rip(1, 100, 1.0)
        sampler.observe_job_update(1, "ripping")
        sampler.observe_job_update(1, object())  # nonsense state

    async def test_a_broken_sampler_does_not_stop_a_job_update(self, monkeypatch):
        def boom(*a, **k):
            raise RuntimeError("bug")

        monkeypatch.setattr(rs.rip_stats, "observe_job_update", boom)
        sent = []

        async def fake_send(message):
            sent.append(message)

        monkeypatch.setattr(ws_manager, "broadcast", fake_send)
        await ws_manager.broadcast_job_update(7, "ripping", progress=12.0)
        assert sent and sent[0]["job_id"] == 7 and sent[0]["progress_percent"] == 12.0

    async def test_samples_for_a_deleted_job_are_dropped(self, broadcasts):
        sampler = rs.RipStatsSampler(reader=FakeHost())
        sampler.observe_job_update(999, "ripping")
        await _rip(sampler, None, 999, 3)
        sampler.observe_job_update(999, "completed")
        await sampler.tick()
        assert await _samples(999) == []


# ---------------------------------------------------------------------------
# The endpoint
# ---------------------------------------------------------------------------


async def _store(job_id: int, points: list[dict]) -> None:
    async with _unit_session_factory() as db:
        db.add_all(RipSample(job_id=job_id, **p) for p in points)
        await db.commit()


@pytest.mark.asyncio
class TestEndpoint:
    async def test_a_running_job(self, client):  # noqa: F811
        job = await _job(state=JobState.RIPPING)
        t1 = await _title(job.id, title_index=1)
        t2 = await _title(job.id, title_index=2)
        await _store(
            job.id,
            [
                {"elapsed_s": 2, "title_id": t1.id, "rip_bps": 10e6, "read_bps": 11e6},
                {"elapsed_s": 4, "title_id": t1.id, "rip_bps": 20e6, "read_bps": None},
                {"elapsed_s": 6, "title_id": t2.id, "rip_bps": 30e6, "net_tx_bps": 5.4},
                {"elapsed_s": 8, "phase": "organize", "net_tx_bps": 90e6, "progress": 99.25},
            ],
        )
        body = (await client.get(f"/api/jobs/{job.id}/stats")).json()
        assert body["live"] is True
        assert body["interval_s"] == rs.INTERVAL_S
        assert body["elapsed_s"] == [2, 4, 6, 8]
        assert body["rip_bps"] == [10e6, 20e6, 30e6, None]
        assert body["read_bps"] == [11e6, None, None, None]
        assert body["write_bps"] == [None] * 4
        assert body["net_tx_bps"] == [None, None, 5, 90e6]
        assert body["progress"][-1] == 99.2
        assert body["tracks"] == [
            {"title_id": t1.id, "title_index": 1, "start_s": 2, "end_s": 4},
            {"title_id": t2.id, "title_index": 2, "start_s": 4, "end_s": 6},
        ]
        assert body["phases"] == [
            {"phase": "rip", "start_s": 2, "end_s": 6},
            {"phase": "organize", "start_s": 6, "end_s": 8},
        ]
        summary = body["summary"]
        assert summary["duration_s"] == 8
        assert summary["rip_bps"] == {"average": 20e6, "peak": 30e6}
        assert summary["write_bps"] == {"average": None, "peak": None}

    async def test_a_finished_job_is_not_live(self, client):  # noqa: F811
        job = await _job(state=JobState.COMPLETED)
        await _store(job.id, [{"elapsed_s": 2, "rip_bps": 1e6}])
        body = (await client.get(f"/api/jobs/{job.id}/stats")).json()
        assert body["live"] is False
        assert body["rip_bps"] == [1e6]

    async def test_a_job_with_no_samples(self, client):  # noqa: F811
        job = await _job(state=JobState.COMPLETED)
        body = (await client.get(f"/api/jobs/{job.id}/stats")).json()
        assert body["elapsed_s"] == []
        assert body["tracks"] == [] and body["phases"] == []
        assert body["summary"]["duration_s"] == 0
        assert body["summary"]["rip_bps"] == {"average": None, "peak": None}

    async def test_includes_samples_not_yet_written(self, client, monkeypatch):  # noqa: F811
        job = await _job(state=JobState.RIPPING)
        await _store(job.id, [{"elapsed_s": 2, "rip_bps": 1e6}])
        unsaved = {"job_id": job.id, "elapsed_s": 4.0, "phase": "rip", "title_id": None}
        unsaved |= {name: 2e6 for name in rs.RATE_FIELDS} | {"progress": 5.0}
        monkeypatch.setattr(rs.rip_stats, "_pending", [unsaved])
        body = (await client.get(f"/api/jobs/{job.id}/stats")).json()
        assert body["elapsed_s"] == [2, 4]
        assert body["rip_bps"] == [1e6, 2e6]

    async def test_unknown_job(self, client):  # noqa: F811
        assert (await client.get("/api/jobs/4040/stats")).status_code == 404

    async def test_samples_go_with_their_jobs(self, client, monkeypatch):  # noqa: F811
        job = await _job(state=JobState.COMPLETED)
        await _store(job.id, [{"elapsed_s": 2, "rip_bps": 1e6}])
        app.dependency_overrides[require_debug] = lambda: None
        from app.services.job_manager import job_manager

        async def nothing_running():
            return 0

        monkeypatch.setattr(job_manager, "drain_active_tasks", nothing_running)
        assert (await client.delete("/api/simulate/reset-all-jobs")).status_code == 200
        assert await _samples(job.id) == []
        async with _unit_session_factory() as db:
            assert (await db.execute(select(DiscJob))).first() is None


MOUNTSTATS = """\
device overlay mounted on / with fstype overlay
device 10.8.11.5:/mnt/belle/media mounted on /data with fstype nfs4 statvers=1.1
\topts:\trw,vers=4.2
\tbytes:\t65567622 8355056480 0 0 41387636 8357777408 10106 4641
device 10.8.11.5:/mnt/belle/media mounted on /data/library with fstype nfs4 statvers=1.1
\tbytes:\t65567622 8355056480 0 0 41387636 8357777408 10106 4641
device nas:/backups mounted on /backup with fstype nfs statvers=1.1
\tbytes:\t1 2 0 0 100 200 0 0
device tmpfs mounted on /tmp with fstype tmpfs
"""


class TestNfsTraffic:
    def test_sums_what_went_over_the_wire_once_per_export(self):
        assert rs.nfs_server_bytes(MOUNTSTATS) == (41387636 + 100, 8357777408 + 200)

    def test_no_nfs_mounts_is_zero(self):
        assert rs.nfs_server_bytes("device tmpfs mounted on /tmp with fstype tmpfs\n") == (0, 0)

    def test_a_container_counts_host_mounted_nfs_as_network(self, tmp_path, monkeypatch):
        stats = tmp_path / "mountstats"
        stats.write_text(MOUNTSTATS, encoding="utf-8")
        monkeypatch.setattr(rs, "MOUNTSTATS_PATH", str(stats))
        monkeypatch.setattr(rs, "_in_container", lambda: False)
        outside = rs.read_counters().net
        monkeypatch.setattr(rs, "_in_container", lambda: True)
        inside = rs.read_counters().net
        assert outside is not None and inside is not None
        # Interface counters only grow between the two readings.
        assert inside[0] - outside[0] >= 41387636 + 100
        assert inside[1] - outside[1] >= 8357777408 + 200

    def test_unreadable_mountstats_keeps_the_interface_figures(self, tmp_path, monkeypatch):
        monkeypatch.setattr(rs, "MOUNTSTATS_PATH", str(tmp_path / "missing"))
        monkeypatch.setattr(rs, "_in_container", lambda: True)
        assert rs.read_counters().net is not None
