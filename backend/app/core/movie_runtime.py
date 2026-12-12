"""Compare a movie disc's feature with the chosen TMDB movie's runtime.

A feature far from the movie's runtime usually means the wrong movie was
chosen: the Deathly Hallows Part 1 disc (146 min) identified as Part 2
(130 min on TMDB). Used by the ``warn_movie_runtime_mismatch`` setting.

The window is lopsided on purpose. TMDB lists the theatrical runtime, so a
feature well under it is suspect, while extended and director's cuts run
longer. A feature more than ``LONGER_TOLERANCE_MIN`` over still warns: the
review lets you confirm an extended cut in one click, and a sequel or a
neighbouring part of a series is often 10-20 minutes apart.
"""

from __future__ import annotations

# Minutes the feature may run under TMDB's runtime before it warns. Disc
# features rarely run more than a few minutes under the theatrical runtime;
# TMDB rounds and sometimes counts the credits differently.
SHORTER_TOLERANCE_MIN = 8
# Minutes the feature may run over TMDB's runtime before it warns.
LONGER_TOLERANCE_MIN = 12


def runtime_mismatch(feature_seconds: int | None, tmdb_runtime_min: int | None) -> int | None:
    """Minutes the feature runs over (+) or under (-) TMDB's runtime, if outside the window.

    None when either length is unknown or the feature is within tolerance.
    """
    if not feature_seconds or not tmdb_runtime_min or feature_seconds <= 0 or tmdb_runtime_min <= 0:
        return None
    feature_min = round(feature_seconds / 60)
    diff = feature_min - tmdb_runtime_min
    if -SHORTER_TOLERANCE_MIN <= diff <= LONGER_TOLERANCE_MIN:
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
