"""Live progress for a title's slow steps (app.core.title_activity)."""

import asyncio
from types import SimpleNamespace

import numpy as np
import pytest

from app.core import title_activity
from app.core.title_activity import (
    full_file_transcription,
    report_audio_extraction,
    report_idle,
    report_percent,
    report_phase,
    snapshot,
    title_activity_target,
    transcription_progress_reporter,
)
from app.matcher.asr_models import FasterWhisperModel


@pytest.fixture
def sent(monkeypatch):
    """Messages broadcast to the browser, in order."""
    messages: list[dict] = []

    async def broadcast(message):
        messages.append(message)

    from app.api import websocket

    monkeypatch.setattr(websocket.manager, "broadcast", broadcast)
    title_activity._activities.clear()
    yield messages
    title_activity._activities.clear()


async def _settle():
    """Let queued reports and their broadcast tasks run."""
    for _ in range(5):
        await asyncio.sleep(0)


def _steps(messages):
    return [
        None if m["activity"] is None else (m["activity"]["phase"], m["activity"]["percent"])
        for m in messages
    ]


@pytest.mark.unit
class TestReports:
    async def test_unbound_reports_do_nothing(self, sent):
        report_phase("asking_ai")
        report_idle()
        assert transcription_progress_reporter() is None
        await _settle()
        assert sent == []

    async def test_phase_and_idle_are_broadcast(self, sent):
        with title_activity_target(4, 7, "ai_check"):
            report_phase("asking_ai")
            await _settle()
            current = snapshot(4, 7)
            assert current["phase"] == "asking_ai"
            assert current["source"] == "ai_check"
            assert current["percent"] is None
            assert current["phase_elapsed_seconds"] >= 0
            report_idle()
            await _settle()
            assert snapshot(4, 7) is None
        await _settle()
        assert sent[0]["type"] == "title_activity"
        assert (sent[0]["job_id"], sent[0]["title_id"]) == (4, 7)
        assert _steps(sent) == [("asking_ai", None), None]

    async def test_leaving_the_binding_clears_the_step(self, sent):
        with title_activity_target(4, 7, "matching"):
            report_phase("asking_ai")
        await _settle()
        assert snapshot(4, 7) is None
        assert _steps(sent) == [("asking_ai", None), None]

    async def test_reporter_needs_a_whole_file_transcription(self, sent):
        with title_activity_target(4, 7, "matching"):
            # Matching's 30-second chunks must not report a percentage.
            assert transcription_progress_reporter() is None
            with full_file_transcription():
                assert transcription_progress_reporter() is not None

    async def test_percent_is_sent_once_per_whole_number(self, sent):
        with title_activity_target(4, 7, "ai_check"):
            with full_file_transcription():
                report = transcription_progress_reporter()
                report(0.0, 1000.0)
                report(4.0, 1000.0)  # 0.4% - still 0
                report(12.0, 1000.0)  # 1%
                report(15.0, 1000.0)  # still 1%
                report(500.0, 1000.0)
                report(2000.0, 1000.0)  # past the end: capped
                await _settle()
                assert snapshot(4, 7)["percent"] == 100
        await _settle()
        assert _steps(sent) == [
            ("preparing", None),
            ("transcribing", 0),
            ("transcribing", 1),
            ("transcribing", 50),
            ("transcribing", 100),
            None,
        ]

    async def test_unknown_length_has_no_percent(self, sent):
        with title_activity_target(4, 7, "ai_check"):
            with full_file_transcription():
                report = transcription_progress_reporter()
                report(0.0, None)
                report(30.0, None)
                await _settle()
                assert snapshot(4, 7)["phase"] == "transcribing"
                assert snapshot(4, 7)["percent"] is None
        await _settle()
        assert _steps(sent) == [("preparing", None), ("transcribing", None), None]

    async def test_reports_from_a_worker_thread_reach_the_loop(self, sent):
        def work():
            with full_file_transcription():
                report = transcription_progress_reporter()
                report(0.0, 100.0)
                report(50.0, 100.0)

        with title_activity_target(4, 7, "ai_check"):
            await asyncio.to_thread(work)
            report_phase("asking_ai")
            await _settle()
            assert snapshot(4, 7)["phase"] == "asking_ai"
        await _settle()
        assert _steps(sent) == [
            ("preparing", None),
            ("transcribing", 0),
            ("transcribing", 50),
            None,
            ("asking_ai", None),
            None,
        ]

    async def test_a_late_report_after_the_binding_ends_is_ignored(self, sent):
        # Matching's timeout abandons the worker thread, which may keep reporting.
        with title_activity_target(4, 7, "matching"):
            target = title_activity._target.get()
        await _settle()
        title_activity._dispatch(target, title_activity._apply_phase, "transcribing", 40)
        await _settle()
        assert snapshot(4, 7) is None
        assert sent == []

    async def test_an_older_binding_does_not_clear_a_newer_one(self, sent):
        with title_activity_target(4, 7, "matching"):
            report_phase("transcribing", 10)
            await _settle()
            with title_activity_target(4, 7, "ai_check"):
                report_phase("asking_ai")
                await _settle()
            # The AI check finished and cleared the title...
            await _settle()
            assert snapshot(4, 7) is None
            # ...and the matcher's leftover percent does not bring its step back.
            title_activity._apply_percent(title_activity._target.get(), "transcribing", 20)
            assert snapshot(4, 7) is None

    async def test_other_titles_are_left_alone(self, sent):
        with title_activity_target(4, 8, "ai_check"):
            report_phase("asking_ai")
            await _settle()
            with title_activity_target(4, 7, "matching"):
                report_phase("transcribing", 5)
            await _settle()
            assert snapshot(4, 8)["phase"] == "asking_ai"
            assert snapshot(4, 7) is None


class _SegmentWhisper:
    """Stands in for faster_whisper.WhisperModel with a known audio length."""

    def transcribe(self, audio, **kwargs):
        segments = [
            SimpleNamespace(start=0.0, end=25.0, text=" One."),
            SimpleNamespace(start=25.0, end=75.0, text=" Two."),
            SimpleNamespace(start=75.0, end=100.0, text=" Three."),
        ]
        return iter(segments), SimpleNamespace(language="en", duration=100.0)


def _fake_model(monkeypatch):
    model = FasterWhisperModel(device="cpu")
    model._model = _SegmentWhisper()
    monkeypatch.setattr(model, "_preprocess_audio", lambda path: np.zeros(16000, dtype=np.float32))
    return model


@pytest.mark.unit
class TestWhisperReportsProgress:
    async def test_whole_file_transcription_reports_segments(self, sent, monkeypatch):
        model = _fake_model(monkeypatch)

        def work():
            with full_file_transcription():
                return model.transcribe("episode.wav")

        with title_activity_target(4, 7, "ai_check"):
            result = await asyncio.to_thread(work)
        await _settle()

        assert result["text"] == "one. two. three."
        assert _steps(sent) == [
            ("preparing", None),
            ("transcribing", 0),
            ("transcribing", 25),
            ("transcribing", 75),
            ("transcribing", 100),
            None,
        ]

    async def test_chunk_transcription_reports_nothing(self, sent, monkeypatch):
        model = _fake_model(monkeypatch)

        with title_activity_target(4, 7, "matching"):
            result = await asyncio.to_thread(model.transcribe, "chunk.wav")
        await _settle()

        assert result["text"] == "one. two. three."
        assert sent == []


@pytest.mark.unit
class TestStepProgress:
    async def test_percent_moves_the_step_it_names_once_per_whole_number(self, sent):
        with title_activity_target(4, 7, "matching"):
            report_phase("sampling", 0)
            report_percent("sampling", 0)
            report_percent("sampling", 33)
            report_percent("sampling", 33)
            report_percent("sampling", 66)
            await _settle()

        assert _steps(sent) == [("sampling", 0), ("sampling", 33), ("sampling", 66)]

    async def test_percent_for_another_step_is_dropped(self, sent):
        with title_activity_target(4, 7, "matching"):
            report_phase("asking_ai")
            report_percent("sampling", 50)
            await _settle()
            assert title_activity.snapshot(4, 7)["phase"] == "asking_ai"
            assert title_activity.snapshot(4, 7)["percent"] is None

        assert _steps(sent) == [("asking_ai", None)]

    async def test_unbound_percent_does_nothing(self, sent):
        report_percent("sampling", 50)
        await _settle()
        assert sent == []

    async def test_audio_extraction_is_a_step_of_whole_file_transcription_only(self, sent):
        with title_activity_target(4, 7, "matching"):
            report_audio_extraction()  # one of matching's 30-second samples
            await _settle()
            assert sent == []

            with full_file_transcription():
                report_audio_extraction()
            await _settle()

        assert _steps(sent) == [("preparing", None), ("extracting_audio", None), None]


def _sample_matcher(tmp_path, monkeypatch, *, text):
    """A matcher with FFmpeg, Whisper and the references stubbed."""
    from unittest.mock import MagicMock

    import numpy as np

    from app.matcher import episode_identification as ei
    from app.matcher.vectorizer_config import apply_tfidf, build_hashing_vectorizer

    matcher = ei.EpisodeMatcher(cache_dir=tmp_path, show_name="Demo", device="cpu")
    counts = build_hashing_vectorizer().transform(["alpha beta", "gamma delta"])
    idf = np.ones(counts.shape[1], dtype=np.float32)
    refs = (apply_tfidf(counts, idf), ["S01E01", "S01E02"], idf)
    model = MagicMock()
    model.transcribe.return_value = {"text": text}
    monkeypatch.setattr(matcher, "_load_precomputed_season", lambda *a, **k: refs)
    monkeypatch.setattr(ei, "get_video_duration", lambda *a, **k: 1800.0)
    monkeypatch.setattr(ei, "get_cached_model", lambda *a, **k: model)
    monkeypatch.setattr(matcher, "extract_audio_chunk", lambda *a, **k: str(tmp_path / "c.wav"))
    return matcher


@pytest.mark.unit
class TestMatchingReportsItsSteps:
    async def test_a_track_being_matched_shows_each_step_then_clears(
        self, sent, tmp_path, monkeypatch
    ):
        from app.matcher import episode_identification as ei

        matcher = _sample_matcher(tmp_path, monkeypatch, text="no vote here whatsoever friend")
        monkeypatch.setattr(ei, "select_chunk_vote", lambda *a, **k: None)
        monkeypatch.setattr(matcher, "_match_full_file", lambda *a, **k: None)

        with title_activity_target(4, 7, "matching"):
            await asyncio.to_thread(matcher.identify_episode, tmp_path / "demo.mkv", tmp_path, 1)
            await _settle()
            assert title_activity.snapshot(4, 7) is None

        steps = _steps(sent)
        assert steps[:3] == [("loading_references", None), ("loading_model", None), ("sampling", 0)]
        assert steps[-1] is None
        assert all(step[0] == "sampling" for step in steps[2:-1])
        sampling = [step[1] for step in steps[2:-1]]
        assert sampling == sorted(set(sampling))  # climbs, never repeats
        assert 0 < sampling[-1] < 100  # the last report is before the final sample runs

    async def test_matching_with_no_title_bound_reports_nothing(self, sent, tmp_path, monkeypatch):
        from app.matcher import episode_identification as ei

        matcher = _sample_matcher(tmp_path, monkeypatch, text="no vote here whatsoever friend")
        monkeypatch.setattr(ei, "select_chunk_vote", lambda *a, **k: None)
        monkeypatch.setattr(matcher, "_match_full_file", lambda *a, **k: None)

        await asyncio.to_thread(matcher.identify_episode, tmp_path / "demo.mkv", tmp_path, 1)
        await _settle()

        assert sent == []

    async def test_a_failed_match_still_clears_the_step(self, sent, tmp_path, monkeypatch):
        matcher = _sample_matcher(tmp_path, monkeypatch, text="anything")

        def broken(*args, **kwargs):
            raise RuntimeError("no references")

        monkeypatch.setattr(matcher, "_load_precomputed_season", broken)

        with title_activity_target(4, 7, "matching"):
            await asyncio.to_thread(matcher.identify_episode, tmp_path / "demo.mkv", tmp_path, 1)
            await _settle()

        assert _steps(sent)[0] == ("loading_references", None)
        assert _steps(sent)[-1] is None

    async def test_whole_file_transcription_shows_the_audio_extraction(
        self, sent, tmp_path, monkeypatch
    ):
        matcher = _sample_matcher(tmp_path, monkeypatch, text="spoken words " * 10)

        with title_activity_target(4, 7, "ai_check"):
            text = await asyncio.to_thread(matcher.transcribe_full, tmp_path / "demo.mkv")
            await _settle()

        assert text
        # The stub model reports no segments, so no "transcribing" step here;
        # TestWhisperReportsProgress covers that.
        assert _steps(sent) == [("preparing", None), ("extracting_audio", None), None]
