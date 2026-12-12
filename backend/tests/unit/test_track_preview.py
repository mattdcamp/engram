"""Track preview: info, stills and the low-res stream (app.api.preview_routes).

No FFmpeg ever runs here: ``asyncio.create_subprocess_exec`` is replaced by a
fake that records the argument list and plays back canned output, and an
autouse guard fails any test that would spawn a real process.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import preview_routes as pr
from app.api.guards import require_localhost_or_lan
from app.core import track_preview as tp
from app.database import get_session
from app.main import app
from app.models import AppConfig, DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from tests.unit.conftest import _unit_session_factory

FFMPEG = "/fake/bin/ffmpeg"
FFPROBE = "/fake/bin/ffprobe"
JPEG = b"\xff\xd8\xff\xe0fakejpeg\xff\xd9"

PROBE_JSON = json.dumps(
    {
        "format": {"duration": "2640.512000"},
        "streams": [
            {"codec_type": "video", "width": 1920, "height": 1080, "sample_aspect_ratio": "1:1"}
        ],
        "chapters": [
            {"start_time": "0.000000", "tags": {"title": "Chapter 01"}},
            {"start_time": "95.500000", "tags": {"title": "Chapter 02"}},
            {"start_time": "900.000000", "tags": {}},
        ],
    }
)


# --- The fake process layer --------------------------------------------------


class FakeStdout:
    def __init__(self, chunks: list[bytes], hang: bool) -> None:
        self._chunks = list(chunks)
        self._hang = hang
        self._released = asyncio.Event()

    async def read(self, _n: int) -> bytes:
        if self._chunks:
            return self._chunks.pop(0)
        if self._hang:
            await self._released.wait()
        return b""


class FakeProcess:
    def __init__(
        self,
        stdout: bytes = b"",
        stderr: bytes = b"",
        returncode: int = 0,
        chunks: list[bytes] | None = None,
        hang: bool = False,
        gate: asyncio.Event | None = None,
    ) -> None:
        self._out, self._err, self._code = stdout, stderr, returncode
        self._gate = gate
        self._hang = hang
        self.returncode: int | None = None
        self.killed = False
        self.stdout = FakeStdout(chunks or [], hang)

    async def communicate(self):
        if self._hang:
            await asyncio.Event().wait()  # until killed / cancelled
        if self._gate is not None:
            await self._gate.wait()
        self.returncode = self._code
        return self._out, self._err

    def kill(self) -> None:
        self.killed = True
        self.returncode = -9
        self.stdout._released.set()

    async def wait(self) -> int:
        return self.returncode if self.returncode is not None else 0


class Spawner:
    """Stands in for asyncio.create_subprocess_exec; records each call's args."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []
        self.kwargs: list[dict] = []
        self.procs: list[FakeProcess] = []
        self.probe = lambda: FakeProcess(stdout=PROBE_JSON.encode())
        self.frame = lambda: FakeProcess(stdout=JPEG)
        self.stream = lambda: FakeProcess(chunks=[b"moov", b"moof-mdat"])

    async def __call__(self, *args, **kwargs):
        argv = [str(a) for a in args]
        self.calls.append(argv)
        self.kwargs.append(kwargs)
        if argv[0] == FFPROBE:
            proc = self.probe()
        elif "pipe:1" in argv and "mp4" in argv:
            proc = self.stream()
        elif "-frames:v" in argv:
            proc = self.frame()
        else:
            proc = self.probe()
        self.procs.append(proc)
        return proc

    def of(self, kind: str) -> list[list[str]]:
        if kind == "frame":
            return [c for c in self.calls if "-frames:v" in c]
        return [c for c in self.calls if "mp4" in c]


@pytest.fixture(autouse=True)
def _no_real_processes(monkeypatch):
    def refuse(*_a, **_k):
        raise AssertionError("a test tried to start a real process")

    monkeypatch.setattr(subprocess, "Popen", refuse)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", refuse)
    monkeypatch.setattr(asyncio, "create_subprocess_shell", refuse)


@pytest.fixture(autouse=True)
def _fresh_state(tmp_path):
    pr.reset_state_for_tests(tmp_path / "frame-cache")
    yield
    pr.reset_state_for_tests(tmp_path / "frame-cache")


@pytest.fixture
def spawner(monkeypatch):
    s = Spawner()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", s)
    return s


@pytest.fixture
def tools(monkeypatch):
    """ffmpeg and ffprobe both "found"; tests can swap the value."""
    holder = {"tools": tp.Tools(ffmpeg=FFMPEG, ffprobe=FFPROBE)}
    monkeypatch.setattr(tp, "locate_tools", lambda _configured: holder["tools"])
    return holder


# --- DB seeding (as in test_media_endpoints) --------------------------------


async def _seed(tmp_path: Path, *, ripped: bool = True, allow_lan: bool = False):
    staging = tmp_path / "staging"
    staging.mkdir(exist_ok=True)
    media = staging / "title_01.mkv"
    media.write_bytes(b"MKV" * 100)
    async with _unit_session_factory() as session:
        session.add(
            AppConfig(
                makemkv_path="/usr/bin/makemkvcon",
                staging_path=str(staging),
                library_movies_path=str(tmp_path / "movies"),
                library_tv_path=str(tmp_path / "tv"),
                allow_lan_access=allow_lan,
            )
        )
        job = DiscJob(
            drive_id="D:",
            volume_label="TEST_DISC",
            content_type=ContentType.TV,
            state=JobState.REVIEW_NEEDED,
            detected_title="Test Show",
            detected_season=1,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        title = DiscTitle(
            job_id=job.id,
            title_index=1,
            duration_seconds=2640,
            file_size_bytes=300,
            state=TitleState.REVIEW,
            output_filename=str(media) if ripped else None,
        )
        session.add(title)
        await session.commit()
        await session.refresh(title)
        return job, title, media


def _base(job, title) -> str:
    return f"/api/jobs/{job.id}/titles/{title.id}/preview"


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    app.dependency_overrides[require_localhost_or_lan] = lambda: None
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


# --- Pure helpers -----------------------------------------------------------


class TestParameters:
    @pytest.mark.parametrize(
        ("t", "expected"),
        [
            (0, 0.0),
            (0.9, 0.0),
            (1.1, 2.0),
            (10.4, 10.0),
            (11.0, 12.0),
            (-50, 0.0),
            (float("nan"), 0.0),
        ],
    )
    def test_still_times_snap_to_a_two_second_grid(self, t, expected):
        assert tp.quantize_seconds(t, 600.0) == expected

    def test_still_time_never_passes_the_end(self):
        assert tp.quantize_seconds(10_000, 100.5) == 98.0
        assert tp.quantize_seconds(99.4, 100.5) == 98.0
        assert tp.quantize_seconds(float("inf"), 100.0) == 0.0

    @pytest.mark.parametrize(
        ("w", "expected"),
        [(None, 480), (480, 480), (500, 480), (90, 160), (5000, 1280), (-3, 160), (700, 640)],
    )
    def test_width_is_clamped_and_snapped(self, w, expected):
        assert tp.clamp_width(w) == expected

    def test_stream_start_is_clamped_inside_the_file(self):
        assert tp.clamp_seconds(-10, 600) == 0.0
        assert tp.clamp_seconds(900, 600) == 599.0
        assert tp.clamp_seconds(123.25, 600) == 123.25
        assert tp.clamp_seconds(float("nan"), 600) == 0.0

    def test_cache_key_depends_on_version_time_and_width(self, tmp_path):
        p = tmp_path / "a.mkv"
        base = tp.frame_cache_key(p, "v1", 10.0, 480)
        assert base == tp.frame_cache_key(p, "v1", 10.0, 480)
        assert base.endswith(".jpg") and len(base) == 68
        assert base != tp.frame_cache_key(p, "v2", 10.0, 480)
        assert base != tp.frame_cache_key(p, "v1", 12.0, 480)
        assert base != tp.frame_cache_key(p, "v1", 10.0, 640)
        assert base != tp.frame_cache_key(tmp_path / "b.mkv", "v1", 10.0, 480)

    def test_file_version_changes_when_the_file_is_replaced(self, tmp_path):
        p = tmp_path / "a.mkv"
        p.write_bytes(b"one")
        before = tp.file_version(p)
        p.write_bytes(b"second rip")
        os.utime(p, ns=(1, 1))
        assert tp.file_version(p) != before


class TestArguments:
    def test_frame_seeks_before_the_input_and_takes_one_scaled_frame(self, tmp_path):
        media = tmp_path / "t.mkv"
        args = tp.build_frame_args(FFMPEG, media, 96.0, 640)
        assert args[0] == FFMPEG
        assert args.index("-ss") < args.index("-i")
        assert args[args.index("-ss") + 1] == "96.000"
        assert args[args.index("-i") + 1] == str(media)
        assert args[args.index("-frames:v") + 1] == "1"
        vf = args[args.index("-vf") + 1]
        assert "scale=w=640:h=trunc(ow/dar/2)*2" in vf
        assert args[args.index("-map") + 1] == "0:v:0"
        assert args[-1] == "pipe:1"
        assert all(isinstance(a, str) for a in args)

    def test_stream_is_fragmented_mp4_h264_aac_from_the_start_time(self, tmp_path):
        media = tmp_path / "t.mkv"
        args = tp.build_stream_args(FFMPEG, media, 1234.5)
        assert args.index("-ss") < args.index("-i")
        assert args[args.index("-ss") + 1] == "1234.500"
        assert args[args.index("-c:v") + 1] == "libx264"
        assert args[args.index("-c:a") + 1] == "aac"
        assert args[args.index("-ac") + 1] == "2"
        assert args[args.index("-pix_fmt") + 1] == "yuv420p"
        assert args[args.index("-movflags") + 1] == "frag_keyframe+empty_moov+default_base_moof"
        assert args[args.index("-f") + 1] == "mp4"
        assert "0:a:0?" in args  # audio optional: a silent track still plays
        assert f"h={tp.STREAM_HEIGHT}" in args[args.index("-vf") + 1]
        assert args[-1] == "pipe:1"

    def test_ffprobe_asks_for_json_format_chapters_and_the_video_stream(self, tmp_path):
        args = tp.build_ffprobe_args(FFPROBE, tmp_path / "t.mkv")
        assert args[:1] == [FFPROBE]
        assert {"-show_format", "-show_chapters", "-show_streams"} <= set(args)
        assert args[args.index("-print_format") + 1] == "json"
        assert args[args.index("-select_streams") + 1] == "v:0"


class TestParsing:
    def test_ffprobe_json(self):
        info = tp.parse_ffprobe_json(PROBE_JSON)
        assert info.can_preview
        assert info.duration_seconds == pytest.approx(2640.512)
        assert (info.width, info.height) == (1920, 1080)
        assert [c.start_seconds for c in info.chapters] == [0.0, 95.5, 900.0]
        assert info.chapters[1].title == "Chapter 02"
        assert info.chapters[2].title is None

    def test_anamorphic_dvd_reports_its_shown_width(self):
        data = {
            "format": {"duration": "1300"},
            "streams": [
                {"codec_type": "video", "width": 720, "height": 480, "sample_aspect_ratio": "32:27"}
            ],
        }
        info = tp.parse_ffprobe_json(json.dumps(data))
        assert (info.width, info.height) == (854, 480)

    def test_no_video_stream_cannot_be_previewed(self):
        info = tp.parse_ffprobe_json(json.dumps({"format": {"duration": "60"}, "streams": []}))
        assert not info.can_preview
        assert "no video" in (info.reason or "")

    def test_chapters_past_the_end_are_dropped(self):
        data = json.loads(PROBE_JSON)
        data["chapters"].append({"start_time": "2640.6"})
        assert len(tp.parse_ffprobe_json(json.dumps(data)).chapters) == 3

    def test_ffmpeg_banner_fallback(self):
        banner = """Input #0, matroska,webm, from 'title_t00.mkv':
  Metadata:
    title           : SHOW_S1D1
  Duration: 00:44:00.51, start: 0.000000, bitrate: 25123 kb/s
  Chapters:
    Chapter #0:0: start 0.000000, end 95.500000
      Metadata:
        title           : Chapter 01
    Chapter #0:1: start 95.500000, end 900.000000
      Metadata:
        title           : Chapter 02
    Chapter #0:2: start 900.000000, end 2640.510000
  Stream #0:0(eng): Video: h264 (High), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps
  Stream #0:1(eng): Audio: dts (DTS-HD MA), 48000 Hz, 5.1(side), s32p (24 bit)
At least one output file must be specified
"""
        info = tp.parse_ffmpeg_banner(banner)
        assert info.can_preview
        assert info.duration_seconds == pytest.approx(2640.51)
        assert (info.width, info.height) == (1920, 1080)
        assert [(c.index, c.start_seconds, c.title) for c in info.chapters] == [
            (0, 0.0, "Chapter 01"),
            (1, 95.5, "Chapter 02"),
            (2, 900.0, None),
        ]


class TestCaches:
    def test_info_cache_is_bounded_and_keyed_by_version(self, tmp_path):
        cache = tp.InfoCache(max_entries=2)
        info = tp.PreviewInfo(10.0, 1, 1)
        cache.put(tmp_path / "a", "v1", info)
        assert cache.get(tmp_path / "a", "v1") is info
        assert cache.get(tmp_path / "a", "v2") is None
        cache.put(tmp_path / "b", "v1", info)
        cache.put(tmp_path / "c", "v1", info)
        assert cache.get(tmp_path / "a", "v1") is None  # oldest went

    def test_frame_cache_trims_oldest_first(self, tmp_path):
        cache = tp.FrameCache(tmp_path / "frames", max_files=2, max_bytes=10_000)
        keys = [tp.frame_cache_key(tmp_path / "m", "v", float(i), 480) for i in range(3)]
        for i, key in enumerate(keys):
            cache.write(key, b"x" * 10)
            os.utime(cache.directory / key, (1000 + i, 1000 + i))
        assert cache.trim() == 1
        assert cache.read(keys[0]) is None
        assert cache.read(keys[2]) == b"x" * 10

    def test_frame_cache_trims_by_size(self, tmp_path):
        cache = tp.FrameCache(tmp_path / "frames", max_files=100, max_bytes=25)
        keys = [tp.frame_cache_key(tmp_path / "m", "v", float(i), 480) for i in range(3)]
        for i, key in enumerate(keys):
            cache.write(key, b"x" * 10)
            os.utime(cache.directory / key, (1000 + i, 1000 + i))
        cache.trim()
        assert sorted(p.name for p in cache.directory.iterdir()) == sorted(keys[1:])

    def test_frame_cache_refuses_keys_that_are_not_its_own(self, tmp_path):
        cache = tp.FrameCache(tmp_path / "frames")
        with pytest.raises(ValueError):
            cache.read("../../etc/passwd")

    def test_cache_dir_is_not_beside_the_media(self):
        assert tp.default_frame_cache_dir().name == "engram-preview-frames"


class TestLocateTools:
    def test_prefers_the_configured_ffmpeg_and_its_sibling_ffprobe(self, tmp_path, monkeypatch):
        exe = ".exe" if os.name == "nt" else ""
        ffmpeg = tmp_path / f"ffmpeg{exe}"
        ffprobe = tmp_path / f"ffprobe{exe}"
        ffmpeg.write_bytes(b"")
        ffprobe.write_bytes(b"")
        monkeypatch.setattr(tp.shutil, "which", lambda _n: None)
        assert tp.locate_tools(str(ffmpeg)) == tp.Tools(str(ffmpeg), str(ffprobe))

    def test_falls_back_to_path_and_reports_missing(self, monkeypatch):
        monkeypatch.setattr(tp.shutil, "which", lambda _n: None)
        assert tp.locate_tools("") == tp.Tools(None, None)
        monkeypatch.setattr(tp.shutil, "which", lambda n: f"/usr/bin/{n}")
        assert tp.locate_tools("/does/not/exist") == tp.Tools("/usr/bin/ffmpeg", "/usr/bin/ffprobe")


# --- Endpoints --------------------------------------------------------------


class TestInfoEndpoint:
    async def test_returns_duration_chapters_size(self, client, tmp_path, spawner, tools):
        job, title, media = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/info")
        assert r.status_code == 200
        body = r.json()
        assert body["can_preview"] is True
        assert body["duration_seconds"] == pytest.approx(2640.512)
        assert (body["width"], body["height"]) == (1920, 1080)
        assert [c["start_seconds"] for c in body["chapters"]] == [0.0, 95.5, 900.0]
        assert body["version"] == tp.file_version(media.resolve())
        assert spawner.calls[0][0] == FFPROBE
        assert spawner.calls[0][-1] == str(media.resolve())

    async def test_is_cached_per_file(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        await client.get(f"{_base(job, title)}/info")
        await client.get(f"{_base(job, title)}/info")
        assert len(spawner.calls) == 1

    async def test_falls_back_to_ffmpeg_banner_without_ffprobe(
        self, client, tmp_path, spawner, tools
    ):
        tools["tools"] = tp.Tools(ffmpeg=FFMPEG, ffprobe=None)
        banner = b"  Duration: 00:01:40.00, start: 0\n  Stream #0:0: Video: mpeg2video, 720x480 [SAR 8:9 DAR 4:3]\n"
        spawner.probe = lambda: FakeProcess(stderr=banner, returncode=1)
        job, title, _ = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/info")
        assert r.json()["can_preview"] is True
        assert r.json()["duration_seconds"] == 100.0
        assert spawner.calls[0][:2] == [FFMPEG, "-hide_banner"]

    async def test_without_ffmpeg_says_so(self, client, tmp_path, spawner, tools):
        tools["tools"] = tp.Tools(None, None)
        job, title, _ = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/info")
        assert r.status_code == 200
        assert r.json()["can_preview"] is False
        assert "FFmpeg" in r.json()["reason"]
        assert spawner.calls == []

    async def test_unripped_title_is_404(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path, ripped=False)
        for suffix in ("info", "frame?t=10", "stream?start=10"):
            r = await client.get(f"{_base(job, title)}/{suffix}")
            assert r.status_code == 404, suffix
        assert spawner.calls == []


class TestFrameEndpoint:
    async def test_makes_a_jpeg_at_the_snapped_time_and_width(
        self, client, tmp_path, spawner, tools
    ):
        job, title, media = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/frame", params={"t": 96.7, "w": 700})
        assert r.status_code == 200
        assert r.content == JPEG
        assert r.headers["content-type"] == "image/jpeg"
        assert "immutable" in r.headers["cache-control"]
        (frame_call,) = spawner.of("frame")
        assert frame_call[frame_call.index("-ss") + 1] == "96.000"
        assert "scale=w=640" in frame_call[frame_call.index("-vf") + 1]
        assert frame_call[frame_call.index("-i") + 1] == str(media.resolve())

    async def test_nearby_times_reuse_the_cached_still(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        for t in (10.0, 10.4, 9.6):
            r = await client.get(f"{_base(job, title)}/frame", params={"t": t})
            assert r.status_code == 200
        assert len(spawner.of("frame")) == 1
        assert len(list((tmp_path / "frame-cache").glob("*.jpg"))) == 1

    async def test_matching_etag_is_304(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        first = await client.get(f"{_base(job, title)}/frame", params={"t": 4})
        again = await client.get(
            f"{_base(job, title)}/frame",
            params={"t": 4},
            headers={"If-None-Match": first.headers["etag"]},
        )
        assert again.status_code == 304

    async def test_out_of_range_parameters_are_clamped(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        await client.get(f"{_base(job, title)}/frame", params={"t": -40, "w": 99999})
        await client.get(f"{_base(job, title)}/frame", params={"t": 99999})
        low, high = spawner.of("frame")
        assert low[low.index("-ss") + 1] == "0.000"
        assert "scale=w=1280" in low[low.index("-vf") + 1]
        assert float(high[high.index("-ss") + 1]) <= 2640.512 - 1

    async def test_non_numeric_time_is_rejected(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/frame", params={"t": "1;rm -rf /"})
        assert r.status_code == 422

    async def test_without_ffmpeg_is_503(self, client, tmp_path, spawner, tools):
        tools["tools"] = tp.Tools(None, None)
        job, title, _ = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/frame", params={"t": 4})
        assert r.status_code == 503
        assert "FFmpeg" in r.json()["detail"]

    async def test_empty_output_is_404_and_not_cached(self, client, tmp_path, spawner, tools):
        spawner.frame = lambda: FakeProcess(stdout=b"", returncode=1, stderr=b"boom")
        job, title, _ = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/frame", params={"t": 4})
        assert r.status_code == 404
        assert not list((tmp_path / "frame-cache").glob("*.jpg"))

    async def test_slow_still_is_killed(self, client, tmp_path, spawner, tools, monkeypatch):
        monkeypatch.setattr(tp, "FRAME_TIMEOUT", 0.05)
        spawner.frame = lambda: FakeProcess(hang=True)
        job, title, _ = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/frame", params={"t": 4})
        assert r.status_code == 504
        assert spawner.procs[-1].killed

    async def test_at_most_two_stills_are_made_at_once(self, client, tmp_path, spawner, tools):
        gate = asyncio.Event()
        running = {"now": 0, "peak": 0}

        class Counted(FakeProcess):
            async def communicate(self):
                running["now"] += 1
                running["peak"] = max(running["peak"], running["now"])
                try:
                    await gate.wait()
                    return await super().communicate()
                finally:
                    running["now"] -= 1

        spawner.frame = lambda: Counted(stdout=JPEG)
        job, title, _ = await _seed(tmp_path)
        await client.get(f"{_base(job, title)}/info")  # probe first, so only stills race

        async def release_soon():
            for _ in range(50):
                await asyncio.sleep(0.01)
                if running["now"] >= tp.MAX_FRAME_JOBS:
                    break
            await asyncio.sleep(0.05)
            gate.set()

        results = await asyncio.gather(
            release_soon(),
            *(
                client.get(f"{_base(job, title)}/frame", params={"t": t})
                for t in (10, 20, 30, 40, 50)
            ),
        )
        assert all(r.status_code == 200 for r in results[1:])
        assert running["peak"] == tp.MAX_FRAME_JOBS
        assert len(spawner.of("frame")) == 5


class TestStreamEndpoint:
    async def test_streams_ffmpeg_stdout_from_the_start_time(
        self, client, tmp_path, spawner, tools
    ):
        job, title, media = await _seed(tmp_path)
        r = await client.get(f"{_base(job, title)}/stream", params={"start": 95.5})
        assert r.status_code == 200
        assert r.headers["content-type"] == "video/mp4"
        assert r.headers["x-preview-start"] == "95.500"
        assert r.content == b"moovmoof-mdat"
        (call,) = spawner.of("stream")
        assert call[call.index("-ss") + 1] == "95.500"
        assert call[call.index("-i") + 1] == str(media.resolve())
        assert pr._stream_slots.active == 0  # freed when the body ended

    async def test_start_is_clamped(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        await client.get(f"{_base(job, title)}/stream", params={"start": -5})
        await client.get(f"{_base(job, title)}/stream", params={"start": 10**9})
        low, high = spawner.of("stream")
        assert low[low.index("-ss") + 1] == "0.000"
        assert float(high[high.index("-ss") + 1]) == pytest.approx(2639.512)

    async def test_beyond_the_cap_is_429_and_nothing_starts(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        await client.get(f"{_base(job, title)}/info")
        pr._stream_slots.active = pr._stream_slots.limit
        r = await client.get(f"{_base(job, title)}/stream", params={"start": 0})
        assert r.status_code == 429
        assert "already playing" in r.json()["detail"]
        assert spawner.of("stream") == []

    async def test_spawn_failure_frees_the_slot(self, client, tmp_path, spawner, tools):
        job, title, _ = await _seed(tmp_path)
        await client.get(f"{_base(job, title)}/info")

        def broken():
            raise FileNotFoundError("ffmpeg")

        spawner.stream = broken
        r = await client.get(f"{_base(job, title)}/stream")
        assert r.status_code == 503
        assert pr._stream_slots.active == 0

    async def test_client_disconnect_kills_ffmpeg_and_frees_the_slot(self):
        slots = tp.StreamSlots(limit=2)
        assert slots.try_acquire()
        proc = FakeProcess(chunks=[b"moov"], hang=True)  # would stream forever
        response = pr._TranscodeResponse(tp.StreamSession(proc, slots), media_type="video/mp4")

        sent: list[dict] = []
        first_body = asyncio.Event()

        async def send(message):
            sent.append(message)
            if message["type"] == "http.response.body" and message.get("body"):
                first_body.set()

        async def receive():
            await first_body.wait()
            return {"type": "http.disconnect"}

        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.0"}, "method": "GET"}
        await asyncio.wait_for(response(scope, receive, send), timeout=5)

        assert proc.killed
        assert slots.active == 0
        assert any(m.get("body") == b"moov" for m in sent)

    async def test_teardown_before_the_body_started_still_kills_ffmpeg(self):
        slots = tp.StreamSlots(limit=2)
        assert slots.try_acquire()
        proc = FakeProcess(chunks=[b"moov"], hang=True)
        response = pr._TranscodeResponse(tp.StreamSession(proc, slots), media_type="video/mp4")

        async def send(_message):
            raise OSError("client gone")

        async def receive():
            await asyncio.Event().wait()

        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "method": "GET"}
        with pytest.raises(Exception):  # noqa: B017 — whichever error Starlette surfaces
            await asyncio.wait_for(response(scope, receive, send), timeout=5)
        assert proc.killed
        assert slots.active == 0

    async def test_session_close_is_idempotent(self):
        slots = tp.StreamSlots(limit=1)
        assert slots.try_acquire()
        session = tp.StreamSession(FakeProcess(), slots)
        await session.close()
        await session.close()
        assert slots.active == 0
        assert slots.try_acquire()


class TestGate:
    """All three endpoints sit behind require_localhost_or_lan, like /media."""

    @pytest.fixture
    async def lan_client(self):
        async def override_get_session():
            async with _unit_session_factory() as session:
                yield session

        app.dependency_overrides[get_session] = override_get_session
        transport = ASGITransport(app=app, client=("192.168.1.50", 51234))
        async with AsyncClient(transport=transport, base_url="http://192.168.1.50:8000") as ac:
            yield ac
        app.dependency_overrides.clear()

    @pytest.mark.parametrize("suffix", ["info", "frame?t=4", "stream?start=0"])
    async def test_lan_peer_blocked_when_lan_access_disabled(
        self, lan_client, tmp_path, spawner, tools, suffix
    ):
        job, title, _ = await _seed(tmp_path, allow_lan=False)
        r = await lan_client.get(f"{_base(job, title)}/{suffix}")
        assert r.status_code == 403
        assert spawner.calls == []

    async def test_lan_peer_allowed_when_lan_access_enabled(
        self, lan_client, tmp_path, spawner, tools
    ):
        job, title, _ = await _seed(tmp_path, allow_lan=True)
        r = await lan_client.get(f"{_base(job, title)}/info")
        assert r.status_code == 200

    async def test_spawns_without_a_console_window_on_windows(self, monkeypatch):
        monkeypatch.setattr(tp.sys, "platform", "win32")
        assert "creationflags" in tp.spawn_kwargs()
        monkeypatch.setattr(tp.sys, "platform", "linux")
        assert tp.spawn_kwargs() == {}
