"""Preview a ripped track in the browser: probe it, grab stills, stream a low-res copy.

Rips are MKV with disc-native codecs (MPEG-2, VC-1, H.264, HEVC 10-bit HDR;
DTS/TrueHD/AC-3), which browsers mostly cannot decode. So the server does the
decoding with the FFmpeg Engram already uses and hands the browser things it
can show: a JPEG still for any moment, and a fragmented-MP4 H.264/AAC stream.

This module is the pure part, testable without a server or a real FFmpeg:
argument lists (never shell strings), parameter clamping and quantising, cache
keys, output parsing, the bounded on-disk frame cache, and the process limits.
``app.api.preview_routes`` wires it to HTTP.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

logger = logging.getLogger(__name__)

# --- Parameters -------------------------------------------------------------

#: Stills are taken on a 2 s grid, so scrubbing back and forth reuses them.
FRAME_STEP_SECONDS = 2.0
#: Still widths snap to multiples of this, so few sizes ever get cached.
FRAME_WIDTH_STEP = 160
FRAME_WIDTH_DEFAULT = 480
FRAME_WIDTH_MIN = 160
FRAME_WIDTH_MAX = 1280
#: Streams are scaled to this height (the width follows the display aspect).
STREAM_HEIGHT = 480

#: At most this many FFmpeg processes make stills at once; more requests wait.
MAX_FRAME_JOBS = 2
#: A request waits this long for a still slot before giving up (503).
FRAME_QUEUE_TIMEOUT = 10.0
#: A still that takes longer than this is killed (a bad seek, a broken file).
FRAME_TIMEOUT = 20.0
#: Probing a file (ffprobe or ``ffmpeg -i``) is killed after this long.
PROBE_TIMEOUT = 20.0
#: At most this many playback transcodes run at once; more get 429.
MAX_STREAMS = 2
#: Bytes read from the transcoder per chunk sent to the client.
STREAM_CHUNK = 64 * 1024

#: The frame cache keeps at most this many files and this many bytes.
FRAME_CACHE_MAX_FILES = 4000
FRAME_CACHE_MAX_BYTES = 256 * 1024 * 1024
#: Probe results kept in memory (one per file + mtime).
INFO_CACHE_MAX = 256


def default_frame_cache_dir() -> Path:
    """Under the system temp dir, never beside the media (rips stay untouched)."""
    return Path(tempfile.gettempdir()) / "engram-preview-frames"


def clamp_seconds(value: float, duration: float | None) -> float:
    """Clamp a time into the file: not negative, not past the last second.

    Seeking at or past the end makes FFmpeg produce nothing, so the top is held
    one second short of the duration. NaN and infinities (FastAPI accepts
    ``nan`` for a float query) clamp to 0.
    """
    if value != value or value in (float("inf"), float("-inf")):  # NaN / inf
        value = 0.0
    value = max(0.0, value)
    if duration is not None and duration > 0:
        value = min(value, max(0.0, duration - 1.0))
    return value


def quantize_seconds(value: float, duration: float | None) -> float:
    """Snap a still's time to the 2 s grid, inside the file."""
    snapped = round(clamp_seconds(value, duration) / FRAME_STEP_SECONDS) * FRAME_STEP_SECONDS
    # Snapping can step past the clamp's top by up to a grid step; step back.
    clamped = clamp_seconds(snapped, duration)
    if clamped != snapped:
        snapped = (clamped // FRAME_STEP_SECONDS) * FRAME_STEP_SECONDS
    return float(snapped)


def clamp_width(value: int | None) -> int:
    """Snap a requested still width to a multiple of 160 between 160 and 1280."""
    if value is None:
        value = FRAME_WIDTH_DEFAULT
    value = max(FRAME_WIDTH_MIN, min(FRAME_WIDTH_MAX, int(value)))
    return int(round(value / FRAME_WIDTH_STEP) * FRAME_WIDTH_STEP) or FRAME_WIDTH_MIN


def file_version(path: Path) -> str:
    """A short token that changes when the file is replaced (re-rip) or edited."""
    st = path.stat()
    raw = f"{path}|{st.st_mtime_ns}|{st.st_size}"
    return hashlib.sha256(raw.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def frame_cache_key(path: Path, version: str, seconds: float, width: int) -> str:
    """The cache file name for one still of one version of one file."""
    raw = f"{path}|{version}|{seconds:.3f}|{width}"
    return hashlib.sha256(raw.encode("utf-8", "surrogatepass")).hexdigest() + ".jpg"


# --- FFmpeg location --------------------------------------------------------


@dataclass(frozen=True)
class Tools:
    ffmpeg: str | None
    ffprobe: str | None


def locate_tools(configured_ffmpeg: str | None) -> Tools:
    """Find ffmpeg (Settings path, else PATH) and ffprobe (beside it, else PATH).

    Only looks at the filesystem: nothing is run. FFmpeg builds ship ffprobe in
    the same folder (see ``ffmpeg_env``); without one, the probe falls back to
    parsing ``ffmpeg -i``.
    """
    ffmpeg: str | None = None
    if configured_ffmpeg and configured_ffmpeg.strip():
        candidate = Path(configured_ffmpeg.strip())
        if candidate.is_file():
            ffmpeg = str(candidate)
    if ffmpeg is None:
        ffmpeg = shutil.which("ffmpeg")

    ffprobe: str | None = None
    if ffmpeg:
        name = "ffprobe.exe" if sys.platform == "win32" else "ffprobe"
        sibling = Path(ffmpeg).with_name(name)
        if sibling.is_file():
            ffprobe = str(sibling)
    if ffprobe is None:
        ffprobe = shutil.which("ffprobe")
    return Tools(ffmpeg=ffmpeg, ffprobe=ffprobe)


# --- Argument lists ---------------------------------------------------------

# Deinterlace only frames flagged interlaced (DVD/Blu-ray MPEG-2 and VC-1 are
# often 1080i/480i); progressive sources pass through untouched.
_DEINTERLACE = "yadif=deint=interlaced"


def _common_input(ffmpeg: str, path: Path, seconds: float) -> list[str]:
    # -ss before -i is an input seek: FFmpeg jumps to the keyframe before the
    # time and decodes forward, so a still at 1:30:00 costs the same as one at 0:10.
    return [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-ss",
        f"{seconds:.3f}",
        "-i",
        str(path),
    ]


def build_frame_args(ffmpeg: str, path: Path, seconds: float, width: int) -> list[str]:
    """One JPEG of the first video stream at *seconds*, *width* wide, to stdout.

    The height follows the display aspect ratio (``dar``), so anamorphic DVDs
    come out at their real shape; ``setsar=1`` because JPEG viewers ignore SAR.
    No tone-mapping: an HDR still looks a little flat, which is fine for
    telling what a track is.
    """
    vf = f"{_DEINTERLACE},scale=w={width}:h=trunc(ow/dar/2)*2,setsar=1,format=yuvj420p"
    return [
        *_common_input(ffmpeg, path, seconds),
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-vf",
        vf,
        "-c:v",
        "mjpeg",
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "pipe:1",
    ]


def build_stream_args(ffmpeg: str, path: Path, start: float) -> list[str]:
    """A low-res fragmented-MP4 transcode from *start*, written to stdout.

    H.264 Main at 480 lines (8-bit 4:2:0, so 10-bit HEVC becomes playable),
    AAC stereo at 96 kb/s from the first audio track if there is one. The output
    clock starts at 0, so the player's position is ``start + currentTime``.
    ``empty_moov`` + ``frag_keyframe`` let the browser start playing from the
    first fragment, and a keyframe every 2 s keeps fragments (and so latency)
    small. ``zerolatency`` drops lookahead so the first bytes come quickly.
    """
    vf = f"{_DEINTERLACE},scale=w=trunc(oh*dar/2)*2:h={STREAM_HEIGHT},setsar=1"
    return [
        *_common_input(ffmpeg, path, start),
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-sn",
        "-dn",
        "-vf",
        vf,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-tune",
        "zerolatency",
        "-profile:v",
        "main",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "26",
        "-maxrate",
        "1500k",
        "-bufsize",
        "3000k",
        "-force_key_frames",
        "expr:gte(t,n_forced*2)",
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-b:a",
        "96k",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
    ]


def build_ffprobe_args(ffprobe: str, path: Path) -> list[str]:
    return [
        ffprobe,
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_chapters",
        "-show_streams",
        "-select_streams",
        "v:0",
        str(path),
    ]


def build_ffmpeg_probe_args(ffmpeg: str, path: Path) -> list[str]:
    """``ffmpeg -i`` with no output: prints the file's details to stderr and exits 1."""
    return [ffmpeg, "-hide_banner", "-nostdin", "-i", str(path)]


# --- Probe results ----------------------------------------------------------


@dataclass(frozen=True)
class Chapter:
    index: int
    start_seconds: float
    title: str | None = None


@dataclass(frozen=True)
class PreviewInfo:
    duration_seconds: float
    width: int | None
    height: int | None
    chapters: list[Chapter] = field(default_factory=list)
    can_preview: bool = True
    reason: str | None = None


def _display_size(width: int | None, height: int | None, sar: str | None) -> tuple:
    """Width and height as shown, applying a non-square sample aspect (DVDs)."""
    if not width or not height:
        return width, height
    if sar:
        m = re.fullmatch(r"(\d+)[:/](\d+)", sar.strip())
        if m and int(m.group(1)) and int(m.group(2)):
            num, den = int(m.group(1)), int(m.group(2))
            if num != den:
                width = int(round(width * num / den / 2)) * 2
    return width, height


def _float(value: object) -> float | None:
    try:
        f = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def _finish(duration: float | None, width, height, chapters: list[Chapter]) -> PreviewInfo:
    if width is None or height is None:
        return PreviewInfo(
            duration_seconds=duration or 0.0,
            width=None,
            height=None,
            chapters=chapters,
            can_preview=False,
            reason="This file has no video stream to show.",
        )
    if not duration or duration <= 0:
        return PreviewInfo(
            duration_seconds=0.0,
            width=width,
            height=height,
            chapters=chapters,
            can_preview=False,
            reason="FFmpeg could not read how long this track is.",
        )
    # Chapters at or past the end are noise some discs carry; drop them.
    kept = [c for c in chapters if c.start_seconds < duration]
    return PreviewInfo(duration_seconds=duration, width=width, height=height, chapters=kept)


def parse_ffprobe_json(text: str) -> PreviewInfo:
    """Read ffprobe's ``-print_format json`` output (format, chapters, v:0)."""
    data = json.loads(text or "{}")
    duration = _float((data.get("format") or {}).get("duration"))
    width = height = None
    for stream in data.get("streams") or []:
        if stream.get("codec_type", "video") != "video":
            continue
        w, h = stream.get("width"), stream.get("height")
        if isinstance(w, int) and isinstance(h, int) and w > 0 and h > 0:
            width, height = _display_size(w, h, stream.get("sample_aspect_ratio"))
            if duration is None:
                duration = _float(stream.get("duration"))
            break
    chapters: list[Chapter] = []
    for i, ch in enumerate(
        sorted(data.get("chapters") or [], key=lambda c: _float(c.get("start_time")) or 0)
    ):
        start = _float(ch.get("start_time"))
        if start is None:
            continue
        title = ((ch.get("tags") or {}).get("title") or "").strip() or None
        chapters.append(Chapter(index=i, start_seconds=max(0.0, start), title=title))
    return _finish(duration, width, height, chapters)


_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)")
_CHAPTER_RE = re.compile(r"^\s*Chapter #\d+[:.](\d+): start (-?\d+(?:\.\d+)?)", re.M)
_VIDEO_RE = re.compile(r"Stream #\d+:\d+.*?: Video: .*?(\d{2,5})x(\d{2,5})(?:.*?\[SAR (\d+:\d+))?")
_TITLE_RE = re.compile(r"^\s*title\s*:\s*(.*)$")


def parse_ffmpeg_banner(text: str) -> PreviewInfo:
    """Read ``ffmpeg -i`` stderr when there is no ffprobe: duration, chapters, size."""
    duration = None
    m = _DURATION_RE.search(text)
    if m:
        duration = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    width = height = None
    v = _VIDEO_RE.search(text)
    if v:
        width, height = _display_size(int(v.group(1)), int(v.group(2)), v.group(3))

    chapters: list[Chapter] = []
    lines = text.splitlines()
    for i, line in enumerate(lines):
        cm = _CHAPTER_RE.match(line)
        if not cm:
            continue
        title = None
        # The chapter's "Metadata:" block follows on the next couple of lines.
        for follow in lines[i + 1 : i + 4]:
            if _CHAPTER_RE.match(follow) or "Stream #" in follow:
                break
            tm = _TITLE_RE.match(follow)
            if tm:
                title = tm.group(1).strip() or None
                break
        chapters.append(
            Chapter(index=len(chapters), start_seconds=max(0.0, float(cm.group(2))), title=title)
        )
    return _finish(duration, width, height, chapters)


class InfoCache:
    """Probe results per (path, version), newest last, bounded."""

    def __init__(self, max_entries: int = INFO_CACHE_MAX) -> None:
        self._max = max_entries
        self._items: OrderedDict[tuple[str, str], PreviewInfo] = OrderedDict()

    def get(self, path: Path, version: str) -> PreviewInfo | None:
        key = (str(path), version)
        info = self._items.get(key)
        if info is not None:
            self._items.move_to_end(key)
        return info

    def put(self, path: Path, version: str, info: PreviewInfo) -> None:
        key = (str(path), version)
        self._items[key] = info
        self._items.move_to_end(key)
        while len(self._items) > self._max:
            self._items.popitem(last=False)

    def clear(self) -> None:
        self._items.clear()


# --- Frame cache on disk ----------------------------------------------------


class FrameCache:
    """JPEG stills in one directory, trimmed to a file count and a byte size.

    Least recently used goes first: a hit touches the file's mtime, and a trim
    deletes the oldest mtimes. Writes go through a temp file and ``os.replace``
    so a reader never sees half a JPEG. All methods block (filesystem), so the
    routes call them through ``asyncio.to_thread``.
    """

    def __init__(
        self,
        directory: Path,
        max_files: int = FRAME_CACHE_MAX_FILES,
        max_bytes: int = FRAME_CACHE_MAX_BYTES,
    ) -> None:
        self.directory = directory
        self.max_files = max_files
        self.max_bytes = max_bytes
        self._writes_since_trim = 0

    def _path(self, key: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{64}\.jpg", key):
            raise ValueError("bad frame cache key")
        return self.directory / key

    def read(self, key: str) -> bytes | None:
        path = self._path(key)
        try:
            data = path.read_bytes()
        except OSError:
            return None
        with contextlib.suppress(OSError):
            os.utime(path)
        return data or None

    def write(self, key: str, data: bytes) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self._path(key)
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, path)
        self._writes_since_trim += 1
        # Trimming lists the directory, so do it every 25 writes, not every one.
        if self._writes_since_trim >= 25:
            self._writes_since_trim = 0
            self.trim()

    def trim(self) -> int:
        """Delete oldest stills until both limits hold. Returns how many went."""
        try:
            entries = []
            for p in self.directory.iterdir():
                if p.suffix != ".jpg":
                    continue
                with contextlib.suppress(OSError):
                    st = p.stat()
                    entries.append((st.st_mtime, st.st_size, p))
        except OSError:
            return 0
        entries.sort(key=lambda e: e[0])
        total = sum(e[1] for e in entries)
        count = len(entries)
        removed = 0
        for _mtime, size, p in entries:
            if count <= self.max_files and total <= self.max_bytes:
                break
            with contextlib.suppress(OSError):
                p.unlink()
                removed += 1
            count -= 1
            total -= size
        return removed


# --- Processes --------------------------------------------------------------


def spawn_kwargs() -> dict:
    """Extra subprocess options: no console window per FFmpeg on Windows."""
    if sys.platform == "win32":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}
    return {}


async def kill_process(proc: asyncio.subprocess.Process) -> None:
    """Kill *proc* if it is still running and reap it. Never raises."""
    if proc.returncode is None:
        with contextlib.suppress(ProcessLookupError, OSError):
            proc.kill()
    with contextlib.suppress(Exception):
        await asyncio.wait_for(proc.wait(), timeout=5)


async def run_capture(args: Sequence[str], timeout: float) -> tuple[int, bytes, bytes]:
    """Run *args* (a list, no shell), return (returncode, stdout, stderr).

    Kills the process on timeout (raising ``TimeoutError``) and on cancellation.
    """
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        **spawn_kwargs(),
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except BaseException:
        await kill_process(proc)
        raise
    return proc.returncode if proc.returncode is not None else -1, out, err


class StreamSlots:
    """A hard cap on concurrent playback transcodes. Never waits: full is full."""

    def __init__(self, limit: int = MAX_STREAMS) -> None:
        self.limit = limit
        self.active = 0

    def try_acquire(self) -> bool:
        if self.active >= self.limit:
            return False
        self.active += 1
        return True

    def release(self) -> None:
        self.active = max(0, self.active - 1)


class StreamSession:
    """One running transcode: its stdout as chunks, cleaned up exactly once.

    ``close`` kills FFmpeg (if still running) and frees the stream slot. It is
    called when the body ends, when the client disconnects, and when the
    response is torn down before the body ever started, whichever comes first.
    """

    def __init__(self, proc: asyncio.subprocess.Process, slots: StreamSlots) -> None:
        self.proc = proc
        self._slots = slots
        self._closed = False

    async def chunks(self):
        try:
            assert self.proc.stdout is not None
            while True:
                chunk = await self.proc.stdout.read(STREAM_CHUNK)
                if not chunk:
                    break
                yield chunk
        finally:
            await self.close()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._slots.release()
        await kill_process(self.proc)
