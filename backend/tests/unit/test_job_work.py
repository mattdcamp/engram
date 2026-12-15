"""A job that ends stops the slow work its titles still have running (app.core.job_work).

Discarding a rip in review left an "Ask AI" check running: FFmpeg kept reading a
staging file that cleanup had just deleted, and Whisper went on to transcribe it.
No test here starts a real process: FFmpeg is a stand-in.
"""

import asyncio
import subprocess
import threading
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import pytest

from app.core import job_work, title_activity
from app.core.job_work import WorkStopped, run_ffmpeg, stop_extractions_under, stop_job_work
from app.core.title_activity import full_file_transcription, title_activity_target
from app.matcher.asr_models import FasterWhisperModel
from app.models.disc_job import ContentType, DiscJob, JobState
from tests.unit.conftest import _unit_session_factory


class FakeFfmpeg:
    """A Popen stand-in that "runs" until it is terminated, killed or released."""

    def __init__(self, cmd, *, obeys_terminate=True, **kwargs):
        self.cmd = cmd
        self.pid = 4242
        self.returncode = None
        self.signals: list[str] = []
        self._done = threading.Event()
        self._obeys_terminate = obeys_terminate

    def finish(self, returncode=0):
        self.returncode = returncode
        self._done.set()

    def communicate(self, timeout=None):
        if not self._done.wait(timeout):
            raise subprocess.TimeoutExpired(self.cmd, timeout)
        return "", "stderr text"

    def wait(self, timeout=None):
        if not self._done.wait(timeout):
            raise subprocess.TimeoutExpired(self.cmd, timeout)
        return self.returncode

    def terminate(self):
        self.signals.append("terminate")
        if self._obeys_terminate:
            self.finish(-15)

    def kill(self):
        self.signals.append("kill")
        self.finish(-9)


@pytest.fixture
def ffmpeg(monkeypatch):
    """Every process run_ffmpeg starts, as FakeFfmpeg objects in start order."""

    class Started(list):
        obeys_terminate = True

    started = Started()

    def popen(cmd, **kwargs):
        proc = FakeFfmpeg(cmd, obeys_terminate=started.obeys_terminate)
        started.append(proc)
        return proc

    monkeypatch.setattr(job_work.subprocess, "Popen", popen)
    yield started
    for proc in started:
        proc.finish()
    job_work._extractions.clear()
    job_work._stopped.clear()


def _in_thread(fn, *args, **kwargs):
    """Run fn in a thread; returns (thread, box) where box holds its result or error."""
    box: dict = {}

    def work():
        try:
            box["result"] = fn(*args, **kwargs)
        except BaseException as error:  # noqa: BLE001 - the test inspects it
            box["error"] = error

    thread = threading.Thread(target=work, daemon=True)
    thread.start()
    return thread, box


def _wait_until(condition, timeout=5.0):
    deadline = threading.Event()
    waited = 0.0
    while not condition() and waited < timeout:
        deadline.wait(0.01)
        waited += 0.01
    assert condition()


@pytest.mark.unit
class TestRunFfmpeg:
    def test_a_finished_run_answers_like_subprocess_run(self, ffmpeg, tmp_path):
        thread, box = _in_thread(
            run_ffmpeg, ["ffmpeg", "-i", "x"], source=tmp_path / "a.mkv", timeout=30
        )
        _wait_until(lambda: ffmpeg)
        ffmpeg[0].finish(3)
        thread.join(5)

        result = box["result"]
        assert (result.returncode, result.stderr, result.args) == (
            3,
            "stderr text",
            ["ffmpeg", "-i", "x"],
        )
        assert not job_work._extractions

    def test_a_timeout_kills_the_process_and_is_reported(self, ffmpeg, tmp_path):
        with pytest.raises(subprocess.TimeoutExpired):
            run_ffmpeg(["ffmpeg"], source=tmp_path / "a.mkv", timeout=0.01)

        assert ffmpeg[0].signals == ["kill"]
        assert not job_work._extractions

    def test_stopping_a_folder_ends_only_the_runs_reading_inside_it(self, ffmpeg, tmp_path):
        ours = tmp_path / "job_1"
        theirs = tmp_path / "job_10"
        first, first_box = _in_thread(run_ffmpeg, ["ffmpeg"], source=ours / "t02.mkv", timeout=30)
        second, second_box = _in_thread(
            run_ffmpeg, ["ffmpeg"], source=theirs / "t01.mkv", timeout=30
        )
        _wait_until(lambda: len(job_work._extractions) == 2)
        by_source = {source: proc for proc, source in job_work._extractions.values()}

        assert stop_extractions_under(ours) == 1
        first.join(5)

        assert isinstance(first_box["error"], WorkStopped)
        assert by_source[ours / "t02.mkv"].signals == ["terminate"]
        # "job_10" only shares a name prefix with "job_1": it is another folder.
        assert by_source[theirs / "t01.mkv"].signals == []
        assert second.is_alive()

        by_source[theirs / "t01.mkv"].finish()
        second.join(5)
        assert second_box["result"].returncode == 0
        assert not job_work._extractions
        assert not job_work._stopped

    def test_a_process_that_ignores_the_request_is_killed(self, ffmpeg, tmp_path):
        ffmpeg.obeys_terminate = False
        thread, box = _in_thread(run_ffmpeg, ["ffmpeg"], source=tmp_path / "t.mkv", timeout=30)
        _wait_until(lambda: job_work._extractions)

        assert stop_extractions_under(tmp_path, wait=0.05) == 1
        thread.join(5)

        assert ffmpeg[0].signals == ["terminate", "kill"]
        assert isinstance(box["error"], WorkStopped)

    def test_nothing_running_is_nothing_to_stop(self, tmp_path):
        assert stop_extractions_under(tmp_path) == 0


@pytest.mark.unit
class TestStopJobWork:
    async def test_stops_tasks_transcriptions_and_extractions(self, ffmpeg, tmp_path, monkeypatch):
        cancelled: list[int] = []
        monkeypatch.setattr(job_work, "_cancellers", [lambda job_id: cancelled.append(job_id) or 2])
        thread, box = _in_thread(run_ffmpeg, ["ffmpeg"], source=tmp_path / "t.mkv", timeout=30)
        _wait_until(lambda: job_work._extractions)

        with title_activity_target(89, 911, "ai_check"):
            target = title_activity._target.get()
            await stop_job_work(89, str(tmp_path))

        thread.join(5)
        assert cancelled == [89]
        assert target.stopped
        assert isinstance(box["error"], WorkStopped)

    async def test_without_a_folder_extractions_are_left_alone(self, ffmpeg, tmp_path):
        """An import's "staging" is the user's source folder; another import may read it."""
        thread, box = _in_thread(run_ffmpeg, ["ffmpeg"], source=tmp_path / "t.mkv", timeout=30)
        _wait_until(lambda: job_work._extractions)

        await stop_job_work(5, None)

        assert ffmpeg[0].signals == []
        ffmpeg[0].finish()
        thread.join(5)
        assert box["result"].returncode == 0

    async def test_one_failing_canceller_does_not_skip_the_rest(self, monkeypatch):
        seen: list[int] = []

        def broken(job_id):
            raise RuntimeError("boom")

        monkeypatch.setattr(
            job_work, "_cancellers", [broken, lambda job_id: seen.append(job_id) or 1]
        )

        await stop_job_work(7, None)

        assert seen == [7]


@pytest.mark.unit
class TestJobManagerHook:
    async def _job(self, **fields):
        async with _unit_session_factory() as session:
            job = DiscJob(
                volume_label="GOT_S4D2",
                content_type=ContentType.TV,
                state=JobState.REVIEW_NEEDED,
                **fields,
            )
            session.add(job)
            await session.commit()
            await session.refresh(job)
            return job

    async def test_a_rip_stops_work_in_its_own_staging_folder(self, monkeypatch):
        from app.services.job_manager import job_manager

        calls: list[tuple] = []

        async def stop(job_id, staging_path):
            calls.append((job_id, staging_path))

        monkeypatch.setattr(job_work, "stop_job_work", stop)
        job = await self._job(drive_id="/dev/sr0", staging_path="/data/staging/job_89")

        await job_manager._stop_title_work(job.id, JobState.FAILED)

        assert calls == [(job.id, "/data/staging/job_89")]

    async def test_an_import_never_has_its_source_folder_swept(self, monkeypatch):
        from app.services.job_manager import job_manager

        calls: list[tuple] = []

        async def stop(job_id, staging_path):
            calls.append((job_id, staging_path))

        monkeypatch.setattr(job_work, "stop_job_work", stop)
        job = await self._job(drive_id="import", staging_path="/media/incoming/Show")

        await job_manager._stop_title_work(job.id, JobState.COMPLETED)

        assert calls == [(job.id, None)]

    def test_it_runs_before_staging_cleanup(self):
        from app.services.job_manager import job_manager, state_machine

        callbacks = state_machine._on_terminal_callbacks
        assert callbacks.index(job_manager._stop_title_work) < callbacks.index(
            job_manager._cleanup.on_job_terminal
        )


class _SegmentWhisper:
    """faster-whisper stand-in: three segments over 100 seconds, produced lazily."""

    def __init__(self, on_segment=None):
        self.produced = 0
        self._on_segment = on_segment

    def transcribe(self, audio, **kwargs):
        def segments():
            for start, end in ((0.0, 25.0), (25.0, 75.0), (75.0, 100.0)):
                self.produced += 1
                if self._on_segment:
                    self._on_segment(self.produced)
                yield SimpleNamespace(start=start, end=end, text=" Words.")

        return segments(), SimpleNamespace(language="en", duration=100.0)


def _model(monkeypatch, whisper):
    model = FasterWhisperModel(device="cpu")
    model._model = whisper
    monkeypatch.setattr(model, "_preprocess_audio", lambda path: np.zeros(16000, dtype=np.float32))
    return model


@pytest.fixture
def quiet_broadcasts(monkeypatch):
    async def broadcast(message):
        return None

    from app.api import websocket

    monkeypatch.setattr(websocket.manager, "broadcast", broadcast)
    title_activity._activities.clear()
    yield
    title_activity._activities.clear()


@pytest.mark.unit
class TestWhisperStops:
    async def test_a_job_that_ends_mid_transcription_stops_at_the_next_segment(
        self, quiet_broadcasts, monkeypatch
    ):
        whisper = _SegmentWhisper(
            on_segment=lambda n: title_activity.stop_job(4) if n == 1 else None
        )
        model = _model(monkeypatch, whisper)

        def work():
            with full_file_transcription():
                return model.transcribe("episode.wav")

        with title_activity_target(4, 7, "ai_check"), pytest.raises(WorkStopped):
            await asyncio.to_thread(work)

        # Raised, not swallowed into an empty transcript, and the rest never ran.
        assert whisper.produced == 1

    async def test_a_thread_that_outlived_its_binding_is_still_reached(
        self, quiet_broadcasts, monkeypatch
    ):
        """Cancelling the AI check ends the binding; its worker thread carries on."""
        release = threading.Event()
        whisper = _SegmentWhisper(on_segment=lambda n: release.wait(5) if n == 2 else None)
        model = _model(monkeypatch, whisper)

        def work():
            with full_file_transcription():
                return model.transcribe("episode.wav")

        with title_activity_target(4, 7, "ai_check"):
            running = asyncio.create_task(asyncio.to_thread(work))
            await asyncio.sleep(0.05)
        title_activity.stop_job(4)
        release.set()

        with pytest.raises(WorkStopped):
            await running

    async def test_another_jobs_transcription_carries_on(self, quiet_broadcasts, monkeypatch):
        model = _model(monkeypatch, _SegmentWhisper())

        def work():
            with full_file_transcription():
                return model.transcribe("episode.wav")

        with title_activity_target(4, 7, "ai_check"):
            title_activity.stop_job(5)
            result = await asyncio.to_thread(work)

        assert result["text"]


@pytest.mark.unit
class TestMatcherCleansUp:
    def _matcher(self, tmp_path):
        from app.matcher.audio_streams import AudioPlan
        from app.matcher.episode_identification import EpisodeMatcher

        matcher = EpisodeMatcher(cache_dir=tmp_path, show_name="Test Show", model_name="tiny")
        matcher.audio_plan = lambda *a, **k: AudioPlan("unprobed")
        matcher.temp_dir = tmp_path / "chunks"
        matcher.temp_dir.mkdir()
        return matcher

    @pytest.mark.parametrize(
        ("failure", "raised"),
        [
            (WorkStopped("stopped"), WorkStopped),
            (subprocess.TimeoutExpired(["ffmpeg"], 3338), RuntimeError),
        ],
    )
    def test_an_unfinished_extraction_leaves_no_wav_behind(self, tmp_path, failure, raised):
        """A whole-file wav is hundreds of megabytes and nothing else would delete it."""
        matcher = self._matcher(tmp_path)

        def half_written(cmd, *, source, timeout):
            from pathlib import Path

            Path(cmd[-1]).write_bytes(b"\0" * 4096)
            raise failure

        with (
            patch("app.matcher.episode_identification.run_ffmpeg", side_effect=half_written),
            pytest.raises(raised),
        ):
            matcher.extract_audio_chunk(str(tmp_path / "t02.mkv"), 0, duration=3308)

        assert list(matcher.temp_dir.iterdir()) == []
        assert not matcher.audio_chunks

    def test_a_stopped_whole_file_transcription_returns_nothing_and_caches_nothing(self, tmp_path):
        from app.matcher import episode_identification

        matcher = self._matcher(tmp_path)
        wav = matcher.temp_dir / "whole.wav"

        def extract(video_file, start, duration=None):
            wav.write_bytes(b"\0" * 4096)
            return str(wav)

        def stopped(*args, **kwargs):
            raise WorkStopped("stopped")

        stored: list = []
        with (
            patch.object(episode_identification, "get_video_duration", return_value=3308),
            patch.object(
                episode_identification,
                "get_cached_model",
                return_value=SimpleNamespace(transcribe=stopped),
            ),
            patch.object(episode_identification.transcript_store, "get", return_value=None),
            patch.object(episode_identification.transcript_store, "put", side_effect=stored.append),
            patch.object(matcher, "extract_audio_chunk", side_effect=extract),
            patch.object(matcher, "transcript_file_key", return_value="file-key"),
            patch.object(matcher, "_model_key_for", return_value="model-key"),
        ):
            assert matcher.transcribe_full(str(tmp_path / "t02.mkv")) is None

        assert not wav.exists()
        assert stored == []
        assert not matcher.transcriptions
