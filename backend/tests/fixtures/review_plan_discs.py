"""Discs for review-plan tests, as plain job/title objects.

``blade_runner_48()`` is a 48-track movie disc, the shape that motivated the
v2 review page: one original feature with two localized versions of it, a
shorter theatrical cut, a duplicate listing skipped before the rip, and 43
extras the "skip" extras setting dropped (40 before the rip, 3 after it).
"""

from __future__ import annotations

import json
from types import SimpleNamespace

FEATURE_SECONDS = 7056  # 1:57:36
THEATRICAL_SECONDS = 6792  # 1:53:12
# Three playlists of the same film: the original plays its own title card
# (clip 2); the two localized versions swap in a shared textless clip (20)
# plus a clip of their own, which find_alternate_versions reads as originals
# versus alternates.
ORIGINAL_SEGMENTS = "1,2,3,4,5,6,7,8,9"
ALTERNATE_SEGMENTS = ("1,20,3,4,5,6,7,8,9,21", "1,20,3,4,5,6,7,8,9,22")


def job(**overrides) -> SimpleNamespace:
    fields = {
        "id": 1,
        "content_type": "movie",
        "state": "review_needed",
        "review_reason": "Multiple feature-length titles found. Please select the correct version.",
        "runtime_warning": None,
        "tmdb_id": 78,
        "candidates_json": None,
        "detected_title": "Blade Runner",
        "detected_season": None,
        "backup_status": None,
        "drive_id": "E:",
    }
    fields.update(overrides)
    return SimpleNamespace(**fields)


def title(index: int, **overrides) -> SimpleNamespace:
    details = overrides.pop("details", None)
    fields = {
        "id": 100 + index,
        "title_index": index,
        "duration_seconds": 1500,
        "state": "review",
        "matched_episode": None,
        "match_confidence": 0.0,
        "match_details": json.dumps(details) if details is not None else None,
        "match_source": None,
        "is_extra": False,
        "is_selected": True,
        "video_resolution": "4K",
        "source_filename": f"{800 + index:05d}.mpls",
        "segment_map": f"{100 + index},{200 + index}",
        "organized_to": None,
        "error_message": None,
        "conflict_resolution": None,
        "existing_file_path": None,
        "rerip_attempts": 0,
    }
    fields.update(overrides)
    if "output_filename" not in overrides:
        # Ripped tracks hold a file in staging; skipped and unripped ones do not.
        ripped = fields["state"] in ("review", "matched", "completed")
        fields["output_filename"] = f"/staging/title_t{index:02d}.mkv" if ripped else None
    return SimpleNamespace(**fields)


def extra_seconds(n: int) -> int:
    """Spread the extras from 0:30 to 14:10."""
    return 30 + round(n * (850 - 30) / 42)


def blade_runner_48() -> tuple[SimpleNamespace, list[SimpleNamespace]]:
    titles = [
        title(0, duration_seconds=FEATURE_SECONDS, segment_map=ORIGINAL_SEGMENTS),
        title(1, duration_seconds=FEATURE_SECONDS, segment_map=ALTERNATE_SEGMENTS[0]),
        title(2, duration_seconds=FEATURE_SECONDS + 2, segment_map=ALTERNATE_SEGMENTS[1]),
        title(3, duration_seconds=THEATRICAL_SECONDS, segment_map="30,31,32,33"),
        title(
            4,
            duration_seconds=FEATURE_SECONDS,
            state="skipped",
            is_selected=False,
            source_filename="00001.m2ts",
            segment_map="",
            details={
                "reason": "Same video as title 0 (00800.mpls)",
                "skipped": True,
                "auto_skipped": True,
                "duplicate_of": 0,
            },
        ),
    ]
    for n in range(43):
        index = 5 + n
        seconds = extra_seconds(n)
        if n < 40:
            titles.append(
                title(
                    index,
                    duration_seconds=seconds,
                    state="skipped",
                    is_selected=False,
                    details={
                        "reason": f"{round(seconds / 60)} min: too short to be the feature",
                        "skipped": True,
                        "auto_skipped": True,
                    },
                )
            )
        else:
            titles.append(
                title(
                    index,
                    duration_seconds=seconds,
                    state="completed",
                    is_extra=True,
                    is_selected=False,
                    details={
                        "auto_sorted": "extras",
                        "action": "skipped",
                        "reason": "Not the main feature",
                    },
                )
            )
    return job(), titles


# --- cases the v1 review page handled that the plan has to model ---------------

LIBRARY_MOVIE = "/movies/Blade Runner (1982)/Blade Runner (1982).mkv"
LIBRARY_EPISODE = "/tv/Firefly/Season 01/Firefly - S01E03.mkv"


def file_exists_details(path: str, *, tv: bool = False) -> dict:
    """match_details as the coordinator writes a FILE_EXISTS conflict."""
    message = f"File already exists: {path}"
    if tv:
        message += " — likely a duplicate or extra; reassign the episode or mark it as an Extra."
    return {"error": "file_exists", "message": message}


def rip_failure_details(
    code: str = "incomplete_rip", *, attempts: int = 0, eligible: bool = True
) -> dict:
    """match_details as route_rip_failure_to_review writes them."""
    return {
        "error": code,
        "message": "Incomplete rip: the ripped file is far smaller than the disc-scan size.",
        "rerip_eligible": eligible,
        "rerip_attempts": attempts,
    }


def held_extra(index: int, seconds: int = 900) -> SimpleNamespace:
    """A movie extra held in REVIEW by the "ask" extras policy."""
    return title(
        index,
        duration_seconds=seconds,
        is_extra=True,
        is_selected=False,
        details={"auto_sorted": "extras", "action": "review", "reason": "Not the main feature"},
    )


def movie_library_conflict() -> tuple[SimpleNamespace, list[SimpleNamespace]]:
    """The theatrical cut was filed, but the film is already in the library."""
    return job(review_reason="File already exists in library"), [
        title(0, duration_seconds=FEATURE_SECONDS, is_selected=False),
        title(
            1,
            duration_seconds=THEATRICAL_SECONDS,
            details=file_exists_details(LIBRARY_MOVIE),
            conflict_resolution=None,
        ),
        held_extra(2),
    ]


def movie_with_held_extras() -> tuple[SimpleNamespace, list[SimpleNamespace]]:
    """Two cuts, two held extras, one extra the reviewer discarded already."""
    return job(), [
        title(0, duration_seconds=FEATURE_SECONDS, segment_map=ORIGINAL_SEGMENTS),
        title(1, duration_seconds=THEATRICAL_SECONDS),
        held_extra(2, 600),
        held_extra(3, 840),
        title(4, duration_seconds=300, is_extra=True, state="failed", matched_episode="skip"),
    ]


def bonus_disc() -> tuple[SimpleNamespace, list[SimpleNamespace]]:
    """A bonus disc identified as the film: only held extras, no feature."""
    return job(review_reason="Bonus tracks found."), [held_extra(0, 1500), held_extra(1, 2400)]
