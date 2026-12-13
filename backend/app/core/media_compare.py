"""Compare a new rip with the copy already in the library, before replacing it.

The review page shows the two side by side where Skip / Keep both / Replace are
chosen, with a one-line verdict. This module is the pure part: reading
ffprobe's JSON into a few facts, the resolution label, and the verdict. The
probing itself (subprocess, timeout, cache) is ``app.services.media_probe``.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Literal

Verdict = Literal["better", "worse", "same", "different"]
Basis = Literal["duration", "resolution", "hdr", "size", "equal"]
Fact = Literal["duration", "resolution", "hdr", "video_codec", "size", "audio", "subtitles"]

#: Lengths further apart than this share of the longer one are another cut...
DURATION_TOLERANCE = 0.04
#: ...as long as they are also this many seconds apart (a short extra wobbles).
DURATION_MIN_SECONDS = 20.0
#: At the same resolution and HDR, sizes within this share count as the same.
SIZE_TOLERANCE = 0.10

#: The labels the app already gives a track (``Extractor._parse_resolution``), low to high.
_LABEL_RANK = {"480p": 1, "576p": 2, "720p": 3, "1080p": 4, "4K": 5}


@dataclass(frozen=True)
class MediaFacts:
    """What is known about one media file. Anything not known is None."""

    size_bytes: int | None = None
    #: The file's modified time, ISO 8601 in UTC.
    modified_at: str | None = None
    duration_seconds: float | None = None
    video_codec: str | None = None
    width: int | None = None
    height: int | None = None
    #: "4K", "1080p", "720p", "576p", "480p" (the labels the scan gives a track).
    resolution: str | None = None
    #: "HDR10", "HLG" or "Dolby Vision"; None is SDR when ``probed``, else unknown.
    hdr: str | None = None
    audio_codec: str | None = None
    audio_channels: int | None = None
    audio_tracks: int | None = None
    subtitle_tracks: int | None = None
    #: The file was read with ffprobe; False means only size/time (and stored facts).
    probed: bool = False


def resolution_label(width: int | None, height: int | None) -> str | None:
    """The short label for a frame size, on the scan's thresholds (``Extractor._parse_resolution``)."""
    if not width or not height:
        return None
    if width >= 3800 or height >= 2100:
        return "4K"
    if width >= 1900 or height >= 1000:
        return "1080p"
    if width >= 1200 or height >= 700:
        return "720p"
    if height == 576:
        return "576p"
    if height >= 570 or height == 480:
        return "480p"
    return None


def _int(value: object) -> int | None:
    try:
        number = int(value)  # type: ignore[call-overload]
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _float(value: object) -> float | None:
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")) or number < 0:
        return None
    return number


def _hdr(stream: dict) -> str | None:
    for side in stream.get("side_data_list") or []:
        kind = str(side.get("side_data_type") or "").lower()
        if "dovi" in kind or "dolby vision" in kind:
            return "Dolby Vision"
    transfer = str(stream.get("color_transfer") or "").lower()
    if transfer == "smpte2084":
        return "HDR10"
    if transfer == "arib-std-b67":
        return "HLG"
    return None


def facts_from_ffprobe(text: str) -> MediaFacts:
    """Read ``ffprobe -show_format -show_streams -print_format json`` output.

    Raises ``ValueError`` for output that is not JSON. Takes the first video
    stream; the default audio stream (else the first) gives codec and channels.
    """
    data = json.loads(text or "{}")
    if not isinstance(data, dict):
        raise ValueError("ffprobe output is not an object")
    fmt = data.get("format") or {}
    streams = [s for s in data.get("streams") or [] if isinstance(s, dict)]
    video = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video"
            and not (s.get("disposition") or {}).get("attached_pic")
        ),
        None,
    )
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    subtitles = [s for s in streams if s.get("codec_type") == "subtitle"]
    main_audio = next(
        (s for s in audio if (s.get("disposition") or {}).get("default")),
        audio[0] if audio else None,
    )
    width = _int(video.get("width")) if video else None
    height = _int(video.get("height")) if video else None
    duration = _float(fmt.get("duration"))
    if duration is None and video:
        duration = _float(video.get("duration"))
    return MediaFacts(
        size_bytes=_int(fmt.get("size")),
        duration_seconds=duration,
        video_codec=(str(video.get("codec_name")) if video and video.get("codec_name") else None),
        width=width or None,
        height=height or None,
        resolution=resolution_label(width, height),
        hdr=_hdr(video) if video else None,
        audio_codec=(
            str(main_audio.get("codec_name"))
            if main_audio and main_audio.get("codec_name")
            else None
        ),
        audio_channels=_int(main_audio.get("channels")) if main_audio else None,
        audio_tracks=len(audio),
        subtitle_tracks=len(subtitles),
        probed=True,
    )


@dataclass(frozen=True)
class Comparison:
    """A new rip beside the library copy it would replace."""

    library: MediaFacts
    rip: MediaFacts
    #: The new rip relative to the library copy; None when too little is known.
    verdict: Verdict | None
    #: What decided the verdict.
    basis: Basis | None
    #: The facts that differ, so the page can mark those rows.
    differences: list[Fact] = field(default_factory=list)
    #: False while a file is still waiting to be read (too many for one request): ask again.
    complete: bool = True


def _different_length(a: float | None, b: float | None) -> bool:
    if not a or not b:
        return False
    gap = abs(a - b)
    return gap > DURATION_MIN_SECONDS and gap > DURATION_TOLERANCE * max(a, b)


def _pixels(facts: MediaFacts) -> int | None:
    if facts.width and facts.height:
        return facts.width * facts.height
    return None


def _resolution_order(rip: MediaFacts, library: MediaFacts) -> int | None:
    """1 when the rip is higher resolution, -1 lower, 0 the same, None unknown.

    Labels first (1080p beats 720p however each is cropped); within a label,
    a clearly larger frame counts (a 1440x1080 against a 1920x1080 copy).
    """
    a, b = _LABEL_RANK.get(rip.resolution or ""), _LABEL_RANK.get(library.resolution or "")
    if a is not None and b is not None and a != b:
        return 1 if a > b else -1
    pa, pb = _pixels(rip), _pixels(library)
    if pa and pb:
        if pa > pb * 1.15:
            return 1
        if pb > pa * 1.15:
            return -1
        return 0
    if a is not None and b is not None:
        return 0
    return None


def _size_order(rip: MediaFacts, library: MediaFacts) -> int | None:
    a, b = rip.size_bytes, library.size_bytes
    if not a or not b:
        return None
    if a > b * (1 + SIZE_TOLERANCE):
        return 1
    if b > a * (1 + SIZE_TOLERANCE):
        return -1
    return 0


def _differences(rip: MediaFacts, library: MediaFacts) -> list[Fact]:
    found: list[Fact] = []
    if _different_length(rip.duration_seconds, library.duration_seconds):
        found.append("duration")
    if _resolution_order(rip, library) not in (0, None):
        found.append("resolution")
    if rip.probed and library.probed and rip.hdr != library.hdr:
        found.append("hdr")
    if rip.video_codec and library.video_codec and rip.video_codec != library.video_codec:
        found.append("video_codec")
    if _size_order(rip, library) not in (0, None):
        found.append("size")
    if (
        rip.probed
        and library.probed
        and (
            (rip.audio_codec, rip.audio_channels, rip.audio_tracks)
            != (library.audio_codec, library.audio_channels, library.audio_tracks)
        )
    ):
        found.append("audio")
    if (
        rip.subtitle_tracks is not None
        and library.subtitle_tracks is not None
        and rip.subtitle_tracks != library.subtitle_tracks
    ):
        found.append("subtitles")
    return found


def compare(rip: MediaFacts, library: MediaFacts, *, complete: bool = True) -> Comparison:
    """The new rip relative to the library copy.

    In order: lengths more than a few percent apart are ``different`` (another
    cut: replacing would be a mistake whatever the quality); then resolution;
    then HDR (only when both files were read); then size at the same
    resolution, within a tolerance. Equal on all of that is ``same``. With no
    resolution and no size known on one side, there is no verdict.
    """
    differences = _differences(rip, library)

    def result(verdict: Verdict | None, basis: Basis | None) -> Comparison:
        return Comparison(library, rip, verdict, basis, differences, complete)

    if _different_length(rip.duration_seconds, library.duration_seconds):
        return result("different", "duration")
    resolution = _resolution_order(rip, library)
    if resolution:
        return result("better" if resolution > 0 else "worse", "resolution")
    if rip.probed and library.probed and bool(rip.hdr) != bool(library.hdr):
        return result("better" if rip.hdr else "worse", "hdr")
    size = _size_order(rip, library)
    if resolution is None and size is None:
        return result(None, None)
    if size:
        return result("better" if size > 0 else "worse", "size")
    return result("same", "equal")
