"""Reading files with ffprobe for the review page (app.services.media_probe).

No real ffprobe runs here: every test gives the prober a stub runner, and the
one test of ``run_ffprobe`` replaces ``subprocess.run``.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading

import pytest

from app.services import media_probe as mp

PROBE_JSON = json.dumps(
    {
        "format": {"duration": "1300.0", "size": "999"},
        "streams": [
            {"codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080},
            {"codec_type": "audio", "codec_name": "ac3", "channels": 6},
        ],
    }
).encode()


@pytest.fixture(autouse=True)
def no_real_subprocess(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("a test tried to run a real process")

    monkeypatch.setattr(subprocess, "run", refuse)
    monkeypatch.setattr(subprocess, "Popen", refuse)


class Runner:
    """Stands in for ffprobe: counts calls, answers as told."""

    def __init__(self, answer=(0, PROBE_JSON)):
        self.answer = answer
        self.calls: list[list[str]] = []
        self.lock = threading.Lock()

    def __call__(self, args, timeout):
        with self.lock:
            self.calls.append(args)
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer


def _file(tmp_path, name="a.mkv", data=b"x" * 10):
    path = tmp_path / name
    path.write_bytes(data)
    return path


class TestFacts:
    def test_reads_a_file_and_uses_the_disks_size_and_time(self, tmp_path):
        path = _file(tmp_path)
        os.utime(path, (1_700_000_000, 1_700_000_000))
        runner = Runner()
        result = mp.MediaProber(runner).facts([path], "ffprobe")
        found = result.facts[path]
        assert found.probed and found.resolution == "1080p" and found.video_codec == "h264"
        assert found.size_bytes == 10  # the stat, not ffprobe's 999
        assert found.modified_at == "2023-11-14T22:13:20+00:00"
        assert result.pending == set()
        args = runner.calls[0]
        assert args[0] == "ffprobe" and args[-1] == str(path)
        assert "-show_streams" in args and "-show_format" in args

    def test_a_missing_file_is_left_out(self, tmp_path):
        result = mp.MediaProber(Runner()).facts([tmp_path / "gone.mkv"], "ffprobe")
        assert result.facts == {} and result.pending == set()

    def test_without_ffprobe_only_size_and_time(self, tmp_path):
        path = _file(tmp_path)
        runner = Runner()
        found = mp.MediaProber(runner).facts([path], None).facts[path]
        assert found.size_bytes == 10 and found.modified_at and not found.probed
        assert runner.calls == []

    @pytest.mark.parametrize(
        "answer",
        [
            (1, b""),
            (0, b"not json"),
            subprocess.TimeoutExpired("ffprobe", 5),
            OSError("no such program"),
        ],
        ids=["exit-code", "bad-json", "timeout", "oserror"],
    )
    def test_any_failure_gives_size_and_time_only(self, tmp_path, answer):
        path = _file(tmp_path)
        found = mp.MediaProber(Runner(answer)).facts([path], "ffprobe").facts[path]
        assert found.size_bytes == 10 and found.modified_at is not None
        assert not found.probed and found.resolution is None and found.duration_seconds is None


class TestBounds:
    def test_at_most_the_cap_per_request_and_the_rest_wait(self, tmp_path):
        paths = [_file(tmp_path, f"{i}.mkv") for i in range(5)]
        runner = Runner()
        prober = mp.MediaProber(runner, max_per_request=2)
        first = prober.facts(paths, "ffprobe")
        assert len(runner.calls) == 2
        assert set(first.facts) == set(paths[:2])
        assert first.pending == set(paths[2:])
        # Asking again reads the next ones; the first two come from the cache.
        second = prober.facts(paths, "ffprobe")
        assert len(runner.calls) == 4
        assert set(second.facts) == set(paths[:4]) and second.pending == {paths[4]}

    def test_no_run_starts_after_the_time_budget(self, tmp_path):
        paths = [_file(tmp_path, f"{i}.mkv") for i in range(3)]
        now = [0.0]

        def slow(args, timeout):
            now[0] += 10.0
            return 0, PROBE_JSON

        prober = mp.MediaProber(slow, workers=1, budget=5.0, clock=lambda: now[0])
        result = prober.facts(paths, "ffprobe")
        assert set(result.facts) == {paths[0]}
        assert result.pending == {paths[1], paths[2]}

    def test_the_timeout_is_passed_to_the_runner(self, tmp_path):
        seen = []
        prober = mp.MediaProber(lambda args, t: seen.append(t) or (0, PROBE_JSON), timeout=2.5)
        prober.facts([_file(tmp_path)], "ffprobe")
        assert seen == [2.5]


class TestCache:
    def test_a_file_is_read_once_until_it_changes(self, tmp_path):
        path = _file(tmp_path)
        runner = Runner()
        prober = mp.MediaProber(runner)
        prober.facts([path], "ffprobe")
        prober.facts([path], "ffprobe")
        assert len(runner.calls) == 1
        path.write_bytes(b"y" * 20)  # a new size: another file as far as the cache knows
        assert prober.facts([path], "ffprobe").facts[path].size_bytes == 20
        assert len(runner.calls) == 2

    def test_a_failure_is_retried_only_after_its_ttl(self, tmp_path):
        path = _file(tmp_path)
        now = [0.0]
        runner = Runner((1, b""))
        prober = mp.MediaProber(runner, failure_ttl=60.0, clock=lambda: now[0])
        prober.facts([path], "ffprobe")
        now[0] = 30.0
        prober.facts([path], "ffprobe")
        assert len(runner.calls) == 1
        now[0] = 100.0
        runner.answer = (0, PROBE_JSON)
        assert prober.facts([path], "ffprobe").facts[path].probed
        assert len(runner.calls) == 2

    def test_the_cache_is_bounded(self, tmp_path):
        paths = [_file(tmp_path, f"{i}.mkv") for i in range(3)]
        runner = Runner()
        prober = mp.MediaProber(runner, cache_max=2)
        prober.facts(paths, "ffprobe")
        prober.facts([paths[0]], "ffprobe")  # pushed out by the other two
        assert len(runner.calls) == 4


def test_run_ffprobe_uses_a_timeout_and_no_console_window(monkeypatch):
    seen = {}

    def fake_run(args, **kwargs):
        seen["args"], seen["kwargs"] = args, kwargs
        return subprocess.CompletedProcess(args, 0, stdout=b"{}")

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(mp, "spawn_kwargs", lambda: {"creationflags": 0x08000000})
    assert mp.run_ffprobe(["ffprobe", "x"], 3.0) == (0, b"{}")
    assert seen["kwargs"]["timeout"] == 3.0
    assert seen["kwargs"]["creationflags"] == 0x08000000
    assert seen["kwargs"]["stdin"] is subprocess.DEVNULL
    assert "shell" not in seen["kwargs"]
