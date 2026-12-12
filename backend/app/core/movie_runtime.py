"""Compare a movie disc's feature with the chosen TMDB movie's runtime.

A feature far from the movie's runtime usually means the wrong movie was
chosen: the Deathly Hallows Part 1 disc (146 min) identified as Part 2
(130 min on TMDB). Used by the ``warn_movie_runtime_mismatch`` setting.

The feature may differ from TMDB's runtime by 5 minutes or by 5% of that
runtime, whichever is more, in either direction: 5 min for a 90-minute movie,
6 for one of 130, 9 for one of 180. TMDB rounds and sometimes counts the
credits differently, which that covers; a neighbouring part of a series or a
sequel is usually 10-20 minutes apart, and an extended cut is longer still.
The review lets you confirm an extended cut in one click.
"""

from __future__ import annotations

# The feature is within tolerance when it differs by at most this many minutes...
TOLERANCE_MIN = 5
# ...or by at most this share of TMDB's runtime, whichever allows more.
TOLERANCE_RATIO = 0.05


def runtime_tolerance_min(tmdb_runtime_min: int) -> float:
    """Minutes the feature may run over or under ``tmdb_runtime_min`` without a warning."""
    return max(TOLERANCE_MIN, TOLERANCE_RATIO * tmdb_runtime_min)


def runtime_mismatch(feature_seconds: int | None, tmdb_runtime_min: int | None) -> int | None:
    """Minutes the feature runs over (+) or under (-) TMDB's runtime, if outside the window.

    None when either length is unknown or the feature is within tolerance.
    """
    if not feature_seconds or not tmdb_runtime_min or feature_seconds <= 0 or tmdb_runtime_min <= 0:
        return None
    feature_min = round(feature_seconds / 60)
    diff = feature_min - tmdb_runtime_min
    if abs(diff) <= runtime_tolerance_min(tmdb_runtime_min):
        return None
    return diff


def runtime_warning_text(
    feature_seconds: int | None, tmdb_runtime_min: int | None, movie_name: str | None
) -> str | None:
    """The warning shown on the review page, or None when the lengths agree.

    e.g. "Feature is 146 min; Harry Potter and the Deathly Hallows: Part 2 runs
    130 min on TMDB. Check this is the right movie before you select it."
    """
    diff = runtime_mismatch(feature_seconds, tmdb_runtime_min)
    if diff is None:
        return None
    feature_min = round((feature_seconds or 0) / 60)
    name = movie_name or "the chosen movie"
    hint = (
        "If this is an extended cut, select it as usual."
        if diff > 0
        else "The disc may hold a different movie or a cut-down version."
    )
    return (
        f"Feature is {feature_min} min; {name} runs {tmdb_runtime_min} min on TMDB. "
        f"Check this is the right movie before you select it. {hint}"
    )
