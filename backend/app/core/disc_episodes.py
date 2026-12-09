"""The episodes printed on a disc ("Episodes 5-8"), typed in while it rips.

With the range set, a track is matched only to those episodes of the job's
season, so it can't land on an episode from another disc of the set. Like the
match language, the range rides in a ContextVar bound around each match, so the
subtitle matcher, the fingerprint prepass and the AI matcher read it without a
parameter threaded through every signature. ``asyncio.to_thread`` copies it into
worker threads. Unset (the default) changes nothing.

Episode numbers are in the job's numbering: the same TMDB or TheTVDB numbers the
references use.
"""

from __future__ import annotations

import contextlib
import json
from contextvars import ContextVar
from pathlib import Path

from app.matcher.utils import extract_season_episode

# A disc holds a handful of episodes; a wider range is a typo, not a disc.
MAX_DISC_EPISODES = 40

_disc_episodes_var: ContextVar[frozenset[int] | None] = ContextVar("disc_episodes", default=None)


def encode_disc_episodes(first: int, last: int) -> str:
    """The stored form of an inclusive range: a JSON list of episode numbers."""
    return json.dumps(list(range(first, last + 1)))


def parse_disc_episodes(raw: str | None) -> frozenset[int] | None:
    """The episode set stored on a job, or None when there is none (or it is junk)."""
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, list):
        return None
    episodes = {e for e in data if type(e) is int and e >= 0}
    return frozenset(episodes) or None


def job_disc_episodes(job) -> frozenset[int] | None:
    """The range that applies to ``job``'s matches.

    Only with a known season: a season-unknown job matches across every season,
    where bare episode numbers would mean a different episode in each.
    """
    if job is None or getattr(job, "detected_season", None) is None:
        return None
    return parse_disc_episodes(getattr(job, "disc_episodes_json", None))


def current_disc_episodes() -> frozenset[int] | None:
    return _disc_episodes_var.get()


@contextlib.contextmanager
def disc_episodes_context(episodes: frozenset[int] | None):
    """Bind the disc's episode range for the enclosed code (None means no range)."""
    token = _disc_episodes_var.set(episodes or None)
    try:
        yield
    finally:
        _disc_episodes_var.reset(token)


def reference_episode(key: str) -> int | None:
    """The episode number of a reference: an episode code or a subtitle file path."""
    _season, episode = extract_season_episode(Path(str(key)).stem)
    return episode


def describe_disc_episodes(episodes: frozenset[int] | None) -> str | None:
    """ "E05-E08" for a contiguous range, else the episodes listed."""
    if not episodes:
        return None
    ordered = sorted(episodes)
    if ordered[-1] - ordered[0] + 1 == len(ordered):
        if len(ordered) == 1:
            return f"E{ordered[0]:02d}"
        return f"E{ordered[0]:02d}-E{ordered[-1]:02d}"
    return ", ".join(f"E{e:02d}" for e in ordered)
