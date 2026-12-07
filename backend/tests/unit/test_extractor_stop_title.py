"""Stopping the title MakeMKV is writing, at the extractor.

MakeMKV cannot drop a title from a command that is running, so a stop kills the
command. What must hold afterwards: only the stopped title's file is lost, the
rip carries on, and the outcome is neither a failure nor a stall. And a command
is only ever killed for the title it is writing: a stop that names any other
title leaves it alone.
"""

import asyncio
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from app.core.extractor import STOP_DEQUEUE, STOP_KILL, MakeMKVExtractor

_TEST_POLL = 0.05
_FINAL_SIZE = 4096


class _SteppedProc:
    """A makemkvcon stub that writes real files and can be stopped mid-title.

    Each ``readline`` applies the next step's filesystem effect and returns one
    robot-mode line. A step may carry a ``threading.Event`` to set once it has
    run, and one to wait on before it returns, so a test can stop the process at
    a known point. After ``terminate()`` stdout hits EOF and nothing more is
    written, like a killed process.
    """

    def __init__(self, steps):
        self.returncode = None
        self.stdout = self
        self.stderr = None
        self.terminated = False
        self._steps = list(steps)

    def readline(self) -> str:
        if self.terminated or not self._steps:
            return ""
        effect, reached, hold = self._steps.pop(0)
        time.sleep(0.005)
        if effect is not None:
            path, size = effect
            path.write_bytes(b"\0" * size)
        if reached is not None:
            reached.set()
        if hold is not None:
            hold.wait(timeout=5)
        if self.terminated:
            return ""
        return "PRGV:1,2,65536\n"

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = 1

    def wait(self, timeout=None):
        if self.returncode is None:
            self.returncode = 0
        return self.returncode


def _title_steps(path: Path, *, stop_at_half: tuple | None = None):
    """Steps that write one title in quarters.

    ``stop_at_half`` is ``(reached, hold)``: the half-written step sets
    ``reached`` and then blocks on ``hold``, which is the moment a test stops
    the process.
    """
    steps = []
    for quarter in (1, 2, 3, 4):
        reached, hold = stop_at_half if (stop_at_half and quarter == 2) else (None, None)
        steps.append(((path, _FINAL_SIZE * quarter // 4), reached, hold))
    return steps


async def _stop_when(
    ex: MakeMKVExtractor, job_id: int, reached: threading.Event, hold, index: int, name
):
    """Stop title ``index`` of the job once the fake rip reaches ``reached``."""
    assert await asyncio.to_thread(reached.wait, 5)
    stopped = await asyncio.to_thread(ex.stop_title, job_id, index, name)
    hold.set()
    return stopped


@pytest.mark.unit
class TestStopCurrentTitle:
    async def test_per_title_pass_drops_the_stopped_title_and_rips_the_next(self, tmp_path):
        reached, hold = threading.Event(), threading.Event()
        t02, t05 = tmp_path / "TEST_t02.mkv", tmp_path / "TEST_t05.mkv"
        procs = [
            _SteppedProc(_title_steps(t02, stop_at_half=(reached, hold))),
            _SteppedProc(_title_steps(t05)),
        ]
        started: list[_SteppedProc] = []

        def _fake_popen(cmd, **kwargs):
            started.append(procs[len(started)])
            return started[-1]

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", side_effect=_fake_popen),
        ):
            rip = asyncio.create_task(
                ex.rip_titles("/dev/sr0", tmp_path, title_indices=[2, 5], stall_timeout=0, job_id=7)
            )
            stopped = await _stop_when(ex, 7, reached, hold, 2, "TEST_t02.mkv")
            result = await rip

        assert stopped == STOP_KILL
        assert procs[0].terminated is True
        # The stopped title is gone; the next command ran and finished in full.
        assert len(started) == 2
        assert {p.name for p in tmp_path.glob("*.mkv")} == {"TEST_t05.mkv"}
        assert t05.stat().st_size == _FINAL_SIZE
        # Neither a failure nor a stall, and not a skip-abort of a full pass.
        assert result.success is True
        assert result.stalled_titles is None
        assert result.aborted_for_skip is False
        assert 7 not in ex._stopped_titles

    async def test_stopping_the_only_title_is_not_a_rip_that_wrote_nothing(self, tmp_path):
        # MakeMKV exiting cleanly with no output is a failed rip (#932). A rip
        # the user stopped is not: the command they stopped does not count.
        reached, hold = threading.Event(), threading.Event()
        t02 = tmp_path / "TEST_t02.mkv"
        proc = _SteppedProc(_title_steps(t02, stop_at_half=(reached, hold)))

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", return_value=proc),
        ):
            rip = asyncio.create_task(
                ex.rip_titles("/dev/sr0", tmp_path, title_indices=[2], stall_timeout=0, job_id=8)
            )
            await _stop_when(ex, 8, reached, hold, 2, "TEST_t02.mkv")
            result = await rip

        assert list(tmp_path.glob("*.mkv")) == []
        assert result.success is True
        assert result.output_files == []
        assert result.error_message is None

    async def test_full_disc_pass_keeps_finished_titles_and_ends_for_the_fallback(self, tmp_path):
        # One command writes the whole disc, so stopping title 2 ends the pass.
        # Title 1 had finished and must survive; the caller rips title 3 alone.
        reached, hold = threading.Event(), threading.Event()
        t01, t02 = tmp_path / "TEST_t01.mkv", tmp_path / "TEST_t02.mkv"
        proc = _SteppedProc(
            _title_steps(t01)
            + _title_steps(t02, stop_at_half=(reached, hold))
            + _title_steps(tmp_path / "TEST_t03.mkv")
        )

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", return_value=proc),
        ):
            rip = asyncio.create_task(
                ex.rip_titles(
                    "/dev/sr0",
                    tmp_path,
                    title_indices=None,
                    stall_timeout=0,
                    job_id=9,
                    disc_title_map={1: 1, 2: 2, 3: 3},
                )
            )
            await _stop_when(ex, 9, reached, hold, 2, "TEST_t02.mkv")
            result = await rip

        assert proc.terminated is True
        assert {p.name for p in tmp_path.glob("*.mkv")} == {"TEST_t01.mkv"}
        assert t01.stat().st_size == _FINAL_SIZE
        assert result.success is True
        assert result.aborted_for_skip is True
        assert [p.name for p in result.output_files] == ["TEST_t01.mkv"]

    async def test_a_title_that_stopped_growing_is_still_deleted(self, tmp_path):
        # A title stuck on a read error is not growing, and a file that is not
        # growing reads as finished. It is deleted because the stop names it.
        reached, hold = threading.Event(), threading.Event()
        t02 = tmp_path / "TEST_t02.mkv"
        half = _FINAL_SIZE // 2
        proc = _SteppedProc(
            [
                ((t02, half), None, None),
                # Same size again, held long enough for a poll to see no growth.
                ((t02, half), None, None),
                ((t02, half), reached, hold),
            ]
        )

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", return_value=proc),
        ):
            rip = asyncio.create_task(
                ex.rip_titles("/dev/sr0", tmp_path, title_indices=[2], stall_timeout=0, job_id=10)
            )
            assert await asyncio.to_thread(reached.wait, 5)
            # Let the completion detector record the unchanged size first.
            await asyncio.sleep(_TEST_POLL * 4)
            await asyncio.to_thread(ex.stop_title, 10, 2, "TEST_t02.mkv")
            hold.set()
            result = await rip

        assert list(tmp_path.glob("*.mkv")) == []
        assert result.success is True

    def test_nothing_to_stop_when_no_rip_is_running(self):
        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        assert ex.stop_title(99, 0, "TEST_t00.mkv") is None
        assert 99 not in ex._stopped_titles

    def test_a_scan_or_backup_process_is_never_stopped_this_way(self):
        # Those register a process but no rip preparer; killing one would fail
        # the scan or the backup instead of skipping a title.
        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        proc = _SteppedProc([])
        ex._processes[5] = proc
        assert ex.stop_title(5, 0, None) is None
        assert proc.terminated is False

    async def test_a_stop_that_loses_the_race_is_not_applied_to_the_next_command(self, tmp_path):
        # The first command finishes on its own just as the stop is recorded
        # against it. The second command is a different process and must run
        # to the end untouched.
        t02, t05 = tmp_path / "TEST_t02.mkv", tmp_path / "TEST_t05.mkv"
        first = _SteppedProc(_title_steps(t02))
        second = _SteppedProc(_title_steps(t05))
        started: list[_SteppedProc] = []

        def _fake_popen(cmd, **kwargs):
            if not started:
                started.append(first)
                return first
            # A stale request left behind for the process that already exited.
            ex._stopped_titles[11] = (first, "TEST_t02.mkv")
            started.append(second)
            return second

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", side_effect=_fake_popen),
        ):
            result = await ex.rip_titles(
                "/dev/sr0", tmp_path, title_indices=[2, 5], stall_timeout=0, job_id=11
            )

        assert second.terminated is False
        assert {p.name for p in tmp_path.glob("*.mkv")} == {"TEST_t02.mkv", "TEST_t05.mkv"}
        assert t05.stat().st_size == _FINAL_SIZE
        assert result.success is True


@pytest.mark.unit
class TestAStopOnlyActsOnItsOwnTitle:
    """A command is killed only for the title it is writing."""

    async def test_per_title_pass_refuses_a_stop_that_names_another_title(self, tmp_path):
        # Title 2's command is running. A stop for title 5 (a stale button, a
        # click that raced the previous command ending) must not kill it.
        reached, hold = threading.Event(), threading.Event()
        t02, t05, t07 = (tmp_path / f"TEST_t0{n}.mkv" for n in (2, 5, 7))
        procs = [
            _SteppedProc(_title_steps(t02, stop_at_half=(reached, hold))),
            _SteppedProc(_title_steps(t07)),
        ]
        started: list[_SteppedProc] = []

        def _fake_popen(cmd, **kwargs):
            started.append(procs[len(started)])
            return started[-1]

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", side_effect=_fake_popen),
        ):
            rip = asyncio.create_task(
                ex.rip_titles(
                    "/dev/sr0", tmp_path, title_indices=[2, 7], stall_timeout=0, job_id=20
                )
            )
            stopped = await _stop_when(ex, 20, reached, hold, 5, t05.name)
            result = await rip

        assert stopped is None
        assert procs[0].terminated is False
        assert {p.name for p in tmp_path.glob("*.mkv")} == {t02.name, t07.name}
        assert t02.stat().st_size == _FINAL_SIZE
        assert result.success is True
        assert 20 not in ex._stopped_titles

    async def test_a_title_waiting_for_its_turn_is_dropped_without_killing_the_running_one(
        self, tmp_path
    ):
        # A re-rip of several titles shows them all as ripping from the start.
        # Stopping the one that has not begun must not cost the one that has.
        reached, hold = threading.Event(), threading.Event()
        t02, t05 = tmp_path / "TEST_t02.mkv", tmp_path / "TEST_t05.mkv"
        procs = [
            _SteppedProc(_title_steps(t02, stop_at_half=(reached, hold))),
            _SteppedProc(_title_steps(t05)),
        ]
        started: list[_SteppedProc] = []

        def _fake_popen(cmd, **kwargs):
            started.append(procs[len(started)])
            return started[-1]

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", side_effect=_fake_popen),
        ):
            rip = asyncio.create_task(
                ex.rip_titles(
                    "/dev/sr0", tmp_path, title_indices=[2, 5], stall_timeout=0, job_id=21
                )
            )
            stopped = await _stop_when(ex, 21, reached, hold, 5, None)
            result = await rip

        assert stopped == STOP_DEQUEUE
        assert procs[0].terminated is False
        # Title 5's command never started; title 2 finished in full.
        assert len(started) == 1
        assert {p.name for p in tmp_path.glob("*.mkv")} == {t02.name}
        assert t02.stat().st_size == _FINAL_SIZE
        assert result.success is True

    async def test_full_disc_pass_refuses_a_stop_for_a_title_it_has_moved_past(self, tmp_path):
        # Title 1 finished a moment ago and still shows as ripping; MakeMKV is
        # now writing title 2. Stopping title 1 must not cut title 2 short.
        reached, hold = threading.Event(), threading.Event()
        t01, t02 = tmp_path / "TEST_t01.mkv", tmp_path / "TEST_t02.mkv"
        proc = _SteppedProc(_title_steps(t01) + _title_steps(t02, stop_at_half=(reached, hold)))

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", return_value=proc),
        ):
            rip = asyncio.create_task(
                ex.rip_titles(
                    "/dev/sr0",
                    tmp_path,
                    title_indices=None,
                    stall_timeout=0,
                    job_id=22,
                    disc_title_map={1: 1, 2: 2},
                )
            )
            stopped = await _stop_when(ex, 22, reached, hold, 1, t01.name)
            result = await rip

        assert stopped is None
        assert proc.terminated is False
        assert {p.name for p in tmp_path.glob("*.mkv")} == {t01.name, t02.name}
        assert t02.stat().st_size == _FINAL_SIZE
        assert result.success is True
        assert result.aborted_for_skip is False

    async def test_full_disc_pass_refuses_a_stop_for_a_title_with_no_file(self, tmp_path):
        reached, hold = threading.Event(), threading.Event()
        t01 = tmp_path / "TEST_t01.mkv"
        proc = _SteppedProc(_title_steps(t01, stop_at_half=(reached, hold)))

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", return_value=proc),
        ):
            rip = asyncio.create_task(
                ex.rip_titles(
                    "/dev/sr0",
                    tmp_path,
                    title_indices=None,
                    stall_timeout=0,
                    job_id=23,
                    disc_title_map={1: 1},
                )
            )
            stopped = await _stop_when(ex, 23, reached, hold, 1, None)
            await rip

        assert stopped is None
        assert proc.terminated is False

    async def test_a_dry_run_says_what_would_happen_and_touches_nothing(self, tmp_path):
        reached, hold = threading.Event(), threading.Event()
        t02, t05 = tmp_path / "TEST_t02.mkv", tmp_path / "TEST_t05.mkv"
        procs = [
            _SteppedProc(_title_steps(t02, stop_at_half=(reached, hold))),
            _SteppedProc(_title_steps(t05)),
        ]
        started: list[_SteppedProc] = []

        def _fake_popen(cmd, **kwargs):
            started.append(procs[len(started)])
            return started[-1]

        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", side_effect=_fake_popen),
        ):
            rip = asyncio.create_task(
                ex.rip_titles(
                    "/dev/sr0", tmp_path, title_indices=[2, 5], stall_timeout=0, job_id=24
                )
            )
            assert await asyncio.to_thread(reached.wait, 5)
            running = await asyncio.to_thread(ex.stop_title, 24, 2, t02.name, dry_run=True)
            waiting = await asyncio.to_thread(ex.stop_title, 24, 5, None, dry_run=True)
            other = await asyncio.to_thread(ex.stop_title, 24, 9, None, dry_run=True)
            hold.set()
            result = await rip

        assert (running, waiting, other) == (STOP_KILL, STOP_DEQUEUE, None)
        assert procs[0].terminated is False
        # Nothing was dropped: both commands ran to the end.
        assert len(started) == 2
        assert {p.name for p in tmp_path.glob("*.mkv")} == {t02.name, t05.name}
        assert result.success is True

    async def test_nothing_is_left_registered_when_the_rip_ends(self, tmp_path):
        proc = _SteppedProc(_title_steps(tmp_path / "TEST_t02.mkv"))
        ex = MakeMKVExtractor(makemkv_path=Path("/usr/bin/makemkvcon"))
        with (
            patch("app.core.extractor.FS_POLL_INTERVAL", _TEST_POLL),
            patch("app.core.extractor.subprocess.Popen", return_value=proc),
        ):
            await ex.rip_titles("/dev/sr0", tmp_path, title_indices=[2], stall_timeout=0, job_id=25)

        assert 25 not in ex._running_commands
        assert 25 not in ex._queued_commands
        assert 25 not in ex._last_written_probes
        assert ex.stop_title(25, 2, "TEST_t02.mkv") is None
