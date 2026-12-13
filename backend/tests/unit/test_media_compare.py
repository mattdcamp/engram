"""The rip beside the library copy (app.core.media_compare). Pure: no files, no ffprobe."""

from __future__ import annotations

import json

import pytest

from app.core.media_compare import MediaFacts, compare, facts_from_ffprobe, resolution_label

GB = 1_000_000_000


def facts(**kw) -> MediaFacts:
    base = dict(
        size_bytes=4 * GB,
        duration_seconds=2600.0,
        video_codec="h264",
        width=1920,
        height=1080,
        resolution="1080p",
        hdr=None,
        audio_codec="ac3",
        audio_channels=6,
        audio_tracks=2,
        subtitle_tracks=3,
        probed=True,
    )
    base.update(kw)
    return MediaFacts(**base)


class TestVerdict:
    def test_equal_files_are_the_same(self):
        result = compare(facts(), facts())
        assert (result.verdict, result.basis) == ("same", "equal")
        assert result.differences == []
        assert result.complete

    def test_higher_resolution_is_better(self):
        rip = facts(width=3840, height=2160, resolution="4K", size_bytes=40 * GB)
        result = compare(rip, facts())
        assert (result.verdict, result.basis) == ("better", "resolution")
        assert "resolution" in result.differences and "size" in result.differences

    def test_lower_resolution_is_worse_even_when_bigger(self):
        rip = facts(width=720, height=480, resolution="480p", size_bytes=8 * GB)
        assert compare(rip, facts()).verdict == "worse"

    def test_a_clearly_larger_frame_at_the_same_label_counts(self):
        library = facts(width=1440, height=1080)
        assert compare(facts(), library).verdict == "better"
        # A crop of a few lines does not.
        assert compare(facts(height=1040), facts()).verdict == "same"

    def test_labels_alone_decide_when_frame_sizes_are_unknown(self):
        rip = MediaFacts(resolution="1080p", size_bytes=4 * GB, duration_seconds=2600)
        library = facts(width=1280, height=720, resolution="720p")
        assert compare(rip, library).verdict == "better"

    def test_hdr_decides_at_the_same_resolution(self):
        uhd = dict(width=3840, height=2160, resolution="4K")
        result = compare(facts(**uhd, hdr="HDR10"), facts(**uhd))
        assert (result.verdict, result.basis) == ("better", "hdr")
        assert compare(facts(**uhd), facts(**uhd, hdr="Dolby Vision")).verdict == "worse"

    def test_hdr_is_ignored_when_a_side_was_not_read(self):
        # Unread: hdr None means "unknown", not SDR.
        rip = facts(hdr=None, probed=False)
        result = compare(rip, facts(hdr="HDR10"))
        assert result.basis != "hdr"
        assert "hdr" not in result.differences

    def test_size_decides_at_the_same_resolution_outside_the_tolerance(self):
        assert compare(facts(size_bytes=6 * GB), facts()).verdict == "better"
        assert compare(facts(size_bytes=2 * GB), facts()).verdict == "worse"
        result = compare(facts(size_bytes=int(4.3 * GB)), facts())
        assert result.verdict == "same" and "size" not in result.differences

    def test_a_different_length_is_another_cut_whatever_the_quality(self):
        rip = facts(width=3840, height=2160, resolution="4K", duration_seconds=7800.0)
        result = compare(rip, facts(duration_seconds=7000.0))
        assert (result.verdict, result.basis) == ("different", "duration")
        assert "duration" in result.differences

    def test_a_small_length_wobble_is_not_another_cut(self):
        # 30 s on a 2-hour movie is under 4%; 15 s on a short is under 20 s.
        assert compare(facts(duration_seconds=7230.0), facts(duration_seconds=7200.0)).verdict == (
            "same"
        )
        assert compare(facts(duration_seconds=115.0), facts(duration_seconds=100.0)).verdict == (
            "same"
        )

    def test_too_little_known_gives_no_verdict(self):
        rip = facts()
        library = MediaFacts(modified_at="2024-01-01T00:00:00+00:00")
        result = compare(rip, library)
        assert result.verdict is None and result.basis is None

    def test_sizes_alone_still_compare(self):
        library = MediaFacts(size_bytes=1 * GB)
        assert compare(MediaFacts(size_bytes=4 * GB), library).verdict == "better"

    def test_differences_cover_codec_audio_and_subtitles(self):
        rip = facts(video_codec="hevc", audio_codec="truehd", subtitle_tracks=5)
        assert set(compare(rip, facts()).differences) == {"video_codec", "audio", "subtitles"}

    def test_incomplete_is_carried(self):
        assert compare(facts(), facts(), complete=False).complete is False


class TestResolutionLabel:
    @pytest.mark.parametrize(
        ("w", "h", "label"),
        [
            (3840, 2160, "4K"),
            (1920, 1080, "1080p"),
            (1920, 800, "1080p"),
            (1280, 720, "720p"),
            (720, 576, "576p"),
            (720, 480, "480p"),
            (320, 240, None),
            (None, 1080, None),
        ],
    )
    def test_thresholds_match_the_scan(self, w, h, label):
        assert resolution_label(w, h) == label


def _ffprobe(**over) -> str:
    data = {
        "format": {"duration": "2612.5", "size": "4100000000"},
        "streams": [
            {
                "codec_type": "video",
                "codec_name": "hevc",
                "width": 3840,
                "height": 2160,
                "color_transfer": "smpte2084",
            },
            {"codec_type": "audio", "codec_name": "ac3", "channels": 2},
            {
                "codec_type": "audio",
                "codec_name": "truehd",
                "channels": 8,
                "disposition": {"default": 1},
            },
            {"codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle"},
            {"codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle"},
        ],
    }
    data.update(over)
    return json.dumps(data)


class TestFromFfprobe:
    def test_reads_video_audio_and_subtitles(self):
        found = facts_from_ffprobe(_ffprobe())
        assert found == MediaFacts(
            size_bytes=4_100_000_000,
            duration_seconds=2612.5,
            video_codec="hevc",
            width=3840,
            height=2160,
            resolution="4K",
            hdr="HDR10",
            audio_codec="truehd",
            audio_channels=8,
            audio_tracks=2,
            subtitle_tracks=2,
            probed=True,
        )

    def test_dolby_vision_and_hlg(self):
        dv = _ffprobe(
            streams=[
                {
                    "codec_type": "video",
                    "width": 3840,
                    "height": 2160,
                    "color_transfer": "smpte2084",
                    "side_data_list": [{"side_data_type": "DOVI configuration record"}],
                }
            ]
        )
        assert facts_from_ffprobe(dv).hdr == "Dolby Vision"
        hlg = _ffprobe(streams=[{"codec_type": "video", "color_transfer": "arib-std-b67"}])
        assert facts_from_ffprobe(hlg).hdr == "HLG"

    def test_cover_art_is_not_the_video(self):
        text = _ffprobe(
            streams=[
                {"codec_type": "video", "codec_name": "mjpeg", "width": 600, "height": 900,
                 "disposition": {"attached_pic": 1}},
                {"codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080},
            ]
        )  # fmt: skip
        assert facts_from_ffprobe(text).video_codec == "h264"

    def test_missing_pieces_stay_unknown(self):
        found = facts_from_ffprobe(json.dumps({"format": {}, "streams": []}))
        assert found.duration_seconds is None and found.resolution is None
        assert found.audio_tracks == 0 and found.probed

    def test_not_json_raises(self):
        with pytest.raises(ValueError):
            facts_from_ffprobe("not json")
