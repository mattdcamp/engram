"""Stopping the slow work a job's titles still have running when the job ends.

"Ask AI" on a track transcribes the whole file first: FFmpeg reads the track out
of staging for minutes in a worker thread, then Whisper works through the audio.
Neither used to hear about the job ending. Discarding the rip left FFmpeg reading
a file staging cleanup had just deleted, which over NFS keeps its space held and
leaves the folder behind, and the transcription carried on for a rip nobody wanted.

Three kinds of work are stopped, each in its own way:

- asyncio tasks (the AI check): their owner registers a canceller with
  :func:`on_job_stop`, so this module never imports the routes.
- FFmpeg audio extractions: started through :func:`run_ffmpeg`, which remembers
  the process against the file it reads, so :func:`stop_extractions_under` can
  end every one reading inside a staging folder.
- Whisper: ``app.core.title_activity.stop_job`` makes a whole-file
  transcription's segment loop raise :class:`WorkStopped`.

``JobManager`` calls :func:`stop_job_work` first of the terminal-state callbacks,
so nothing of the job's is still reading staging when cleanup deletes it.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path

from loguru import logger


class WorkStopped(RuntimeError):
    """The job this work belonged to ended, so the work was stopped."""


_lock = threading.Lock()
# id(process) -> (process, the file it reads). Keyed by id because a test double
# need not be hashable; the process object is kept alive by the entry itself.
_extractions: dict[int, tuple[subprocess.Popen, Path]] = {}
# Processes stop_extractions_under ended, so run_ffmpeg can say so.
_stopped: set[int] = set()
# Each cancels a job's asyncio tasks and returns how many it cancelled.
_cancellers: list[Callable[[int], int]] = []


def _absolute(path: str | os.PathLike) -> Path:
    # Not resolve(): that touches the filesystem, and staging is a network share.
    return Path(os.path.abspath(path))


def run_ffmpeg(
    cmd: list[str], *, source: str | os.PathLike, timeout: float | None
) -> subprocess.CompletedProcess:
    """Run an FFmpeg command that reads ``source``, stoppable while it runs.

    Behaves like ``subprocess.run(cmd, capture_output=True, text=True,
    timeout=timeout)``, except that it raises :class:`WorkStopped` when
    :func:`stop_extractions_under` ended the process.
    """
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    key = id(proc)
    with _lock:
        _extractions[key] = (proc, _absolute(source))
    try:
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            raise
        except BaseException:
            proc.kill()
            raise
    finally:
        with _lock:
            _extractions.pop(key, None)
            stopped = key in _stopped
            _stopped.discard(key)
    if stopped:
        raise WorkStopped(f"FFmpeg reading {source} was stopped: its job ended")
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _signal(proc: subprocess.Popen, how: str) -> None:
    try:
        getattr(proc, how)()
    except OSError:
        # Already gone.
        pass


def stop_extractions_under(directory: str | os.PathLike, *, wait: float = 5.0) -> int:
    """End every tracked FFmpeg reading a file inside ``directory``; return how many.

    Blocking: waits up to ``wait`` seconds for them to exit (then kills), so the
    caller can delete the folder knowing none of them still holds a file in it.
    """
    root = _absolute(directory)
    with _lock:
        procs = [proc for proc, source in _extractions.values() if source.is_relative_to(root)]
        _stopped.update(id(proc) for proc in procs)
    for proc in procs:
        _signal(proc, "terminate")
    deadline = time.monotonic() + wait
    for proc in procs:
        try:
            proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            _signal(proc, "kill")
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                logger.warning(f"FFmpeg (pid {proc.pid}) reading under {root} did not exit")
    return len(procs)


def on_job_stop(canceller: Callable[[int], int]) -> None:
    """Register ``canceller(job_id) -> number cancelled`` for a job's asyncio tasks."""
    if canceller not in _cancellers:
        _cancellers.append(canceller)


async def stop_job_work(job_id: int, staging_path: str | None) -> None:
    """Stop the job's AI checks, whole-file transcriptions and audio extractions.

    ``staging_path`` is the job's own staging folder, or None when extractions
    must be left alone: an import job's "staging" is the user's source folder,
    which another import may be reading too.
    """
    from app.core import title_activity

    # Before the tasks are cancelled: a cancelled task's worker thread carries on,
    # and this is what makes its Whisper loop stop.
    title_activity.stop_job(job_id)

    cancelled = 0
    for canceller in _cancellers:
        try:
            cancelled += canceller(job_id)
        except Exception as e:  # noqa: BLE001 - one owner's failure must not skip the rest
            logger.opt(exception=e).error(f"Job {job_id}: could not cancel its tasks")

    stopped = 0
    if staging_path:
        stopped = await asyncio.to_thread(stop_extractions_under, staging_path)

    if cancelled or stopped:
        logger.info(
            f"Job {job_id} ended: cancelled {cancelled} AI check(s), "
            f"stopped {stopped} audio extraction(s)"
        )
