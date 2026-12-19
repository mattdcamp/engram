"""Live progress for a title's slow steps: matching, transcription and the AI request.

Matching a track and the AI match button both take minutes. This module keeps,
per title, which step is running and how far it has got, and pushes each change
to the browser as a ``title_activity`` WebSocket message. The titles endpoint
includes the same state, so a reloaded page picks it up.

The steps, in the order a track can go through them:

- ``queued``: an AI check waiting its turn behind the ones running (several
  tracks asked at once take turns; see ``_llm_match_turn`` in ``app.api.routes``).
- ``fingerprinting``: the audio-fingerprint lookup before matching, when on.
- ``loading_references``: reading the season's reference subtitles.
- ``loading_model``: loading the speech model.
- ``sampling``: transcribing short samples across the track and comparing each
  with the subtitles; the percentage is the share of samples done.
- ``preparing``, ``extracting_audio``, ``transcribing``: a whole-file
  transcription (matching's fallback, and the AI match): getting ready, FFmpeg
  writing the full audio, then Whisper, with the share of the audio done.
- ``asking_ai``: the request to the AI provider.

Who is working on which title travels in a context variable: the AI route and
the matching coordinator bind it with :func:`title_activity_target`, and
``asyncio.to_thread`` copies it into the worker thread that runs Whisper. Code
that reports progress (``transcribe_full``, the Whisper segment loop, the AI
call) therefore needs no ids passed down to it, and does nothing when no title
is bound, as in tests and chunk matching.

Reports may come from a worker thread; they are handed to the event loop the
target was bound on, which owns the state. Only one server process is assumed,
as with the AI match task registry in ``app.api.routes``.

When a job ends, :func:`stop_job` marks its titles' bindings stopped, and the
next segment a whole-file transcription reports raises ``WorkStopped`` instead:
that is the only place a worker thread deep in Whisper can be made to give up.
"""

from __future__ import annotations

import asyncio
import time
import weakref
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Literal

from loguru import logger

from app.core.job_work import WorkStopped

Phase = Literal[
    "queued",
    "fingerprinting",
    "loading_references",
    "loading_model",
    "sampling",
    "preparing",
    "extracting_audio",
    "transcribing",
    "asking_ai",
]
Source = Literal["ai_check", "matching"]


@dataclass(eq=False)
class _Target:
    job_id: int
    title_id: int
    source: Source
    loop: asyncio.AbstractEventLoop
    # Last whole percent sent, so a segment that moves less than 1% sends nothing.
    # Written only by the thread doing the transcription.
    last_percent: int | None = None
    # Set once the binding has ended. A worker thread can outlive it (matching's
    # timeout abandons the thread), and its late reports must not bring a
    # finished title's step back.
    closed: bool = False
    # Set by stop_job when the job ended: a whole-file transcription still
    # running for this binding gives up at its next segment.
    stopped: bool = False


@dataclass
class _Activity:
    owner: _Target
    phase: Phase
    percent: int | None
    phase_started: float = field(default_factory=time.monotonic)

    def to_dict(self) -> dict:
        return {
            "phase": self.phase,
            "percent": self.percent,
            "phase_elapsed_seconds": round(time.monotonic() - self.phase_started, 1),
            "source": self.owner.source,
        }


_target: ContextVar[_Target | None] = ContextVar("title_activity_target", default=None)
# True only inside transcribe_full, so the 30-second chunks matching transcribes
# do not report percentages of their own.
_full_file: ContextVar[bool] = ContextVar("title_activity_full_file", default=False)

_activities: dict[tuple[int, int], _Activity] = {}
# Every binding some code still holds: the context that bound it, or a worker
# thread that outlived that context (its copied context keeps the target alive).
_targets: weakref.WeakSet[_Target] = weakref.WeakSet()
# Broadcast tasks are kept until done so they are not garbage-collected mid-send.
_pending_sends: set[asyncio.Task] = set()


def snapshot(job_id: int, title_id: int) -> dict | None:
    """The title's current step for the titles endpoint, or None when idle."""
    activity = _activities.get((job_id, title_id))
    return activity.to_dict() if activity else None


@contextmanager
def title_activity_target(job_id: int, title_id: int, source: Source) -> Iterator[None]:
    """Bind the title that progress reports in this context belong to.

    Must be entered on the event loop. On exit the title's step is cleared, unless
    a later binding for the same title has taken it over since.
    """
    target = _Target(job_id, title_id, source, asyncio.get_running_loop())
    _targets.add(target)
    token = _target.set(target)
    try:
        yield
    finally:
        _target.reset(token)
        _clear(target)


def stop_job(job_id: int) -> None:
    """Make the job's whole-file transcriptions give up at their next segment.

    Covers a worker thread whose binding has already ended (a cancelled AI check,
    a cancelled matching task), which is exactly the thread nothing else reaches.
    """
    for target in list(_targets):
        if target.job_id == job_id:
            target.stopped = True


@contextmanager
def full_file_transcription() -> Iterator[None]:
    """Mark a whole-file transcription: its Whisper segments report a percentage."""
    report_phase("preparing")
    token = _full_file.set(True)
    try:
        yield
    finally:
        _full_file.reset(token)
        report_idle()


def report_phase(phase: Phase, percent: int | None = None) -> None:
    """Start a step for the bound title. Safe from any thread; no-op when unbound."""
    target = _target.get()
    if target is None:
        return
    target.last_percent = percent
    _dispatch(target, _apply_phase, phase, percent)


def report_percent(phase: Phase, percent: int) -> None:
    """Move the bound title's step along, if ``phase`` is still the step it is on.

    Safe from any thread; no-op when unbound. Sends nothing when the whole
    percent has not changed since the last report.
    """
    target = _target.get()
    if target is None:
        return
    percent = max(0, min(100, int(percent)))
    if percent == target.last_percent:
        return
    target.last_percent = percent
    _dispatch(target, _apply_percent, phase, percent)


def report_audio_extraction() -> None:
    """Start the "extracting_audio" step, inside a whole-file transcription only.

    The 30-second samples matching cuts are part of its ``sampling`` step and
    do not get a step each.
    """
    if _full_file.get():
        report_phase("extracting_audio")


def report_idle() -> None:
    """End the bound title's current step. Safe from any thread; no-op when unbound."""
    target = _target.get()
    if target is None:
        return
    _dispatch(target, _apply_idle)


def transcription_progress_reporter() -> Callable[[float, float | None], None] | None:
    """A callback for Whisper's segment loop, or None when nothing should report.

    Call it with the end time of each finished segment and the audio's length in
    seconds (None when Whisper did not say). The first call starts the
    "transcribing" step; later calls send a new percentage when it reaches the
    next whole number. Once the title's job has ended (:func:`stop_job`) a call
    raises ``WorkStopped``, which ends the transcription.
    """
    target = _target.get()
    if target is None or not _full_file.get():
        return None
    started = False

    def report(position: float, duration: float | None) -> None:
        nonlocal started
        if target.stopped:
            raise WorkStopped(
                f"Transcription for title {target.title_id} was stopped: its job ended"
            )
        percent: int | None = None
        if duration and duration > 0:
            percent = max(0, min(100, int(position / duration * 100)))
        if not started:
            started = True
            target.last_percent = percent
            _dispatch(target, _apply_phase, "transcribing", percent)
            return
        if percent is None or percent == target.last_percent:
            return
        target.last_percent = percent
        _dispatch(target, _apply_percent, "transcribing", percent)

    return report


def _dispatch(target: _Target, fn: Callable[..., None], *args) -> None:
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is target.loop:
        fn(target, *args)
        return
    try:
        target.loop.call_soon_threadsafe(fn, target, *args)
    except RuntimeError:
        # The loop closed (shutdown); progress no longer matters.
        pass


def _apply_phase(target: _Target, phase: Phase, percent: int | None) -> None:
    if target.closed:
        return
    _activities[(target.job_id, target.title_id)] = _Activity(target, phase, percent)
    _send(target)


def _apply_percent(target: _Target, phase: Phase, percent: int) -> None:
    activity = _activities.get((target.job_id, target.title_id))
    if activity is None or activity.owner is not target or activity.phase != phase:
        return
    activity.percent = percent
    _send(target)


def _apply_idle(target: _Target) -> None:
    key = (target.job_id, target.title_id)
    activity = _activities.get(key)
    if activity is None or activity.owner is not target:
        return
    del _activities[key]
    _send(target)


def _clear(target: _Target) -> None:
    # Runs on the loop (the context manager exits there). The worker thread's
    # last reports may still be queued; run the close behind them so none of
    # them lands after it.
    try:
        target.loop.call_soon(_apply_close, target)
    except RuntimeError:
        # The loop is closing (shutdown); there is nothing left to show.
        pass


def _apply_close(target: _Target) -> None:
    target.closed = True
    _apply_idle(target)


def _send(target: _Target) -> None:
    from app.api.websocket import manager as ws_manager

    message = {
        "type": "title_activity",
        "job_id": target.job_id,
        "title_id": target.title_id,
        "activity": snapshot(target.job_id, target.title_id),
    }
    task = target.loop.create_task(ws_manager.broadcast(message))
    _pending_sends.add(task)
    task.add_done_callback(_sent)


def _sent(task: asyncio.Task) -> None:
    _pending_sends.discard(task)
    if not task.cancelled() and (error := task.exception()) is not None:
        logger.debug(f"title_activity broadcast failed: {error}")
