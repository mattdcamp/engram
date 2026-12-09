"""Season 0 (specials, and some shows' miniseries) is a real season, not "unknown"."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.api import routes
from app.matcher.subtitle_provider import OpenSubtitlesProvider
from tests.unit.test_identification_subtitle_prefetch import _coord, _tv_job
from tests.unit.test_llm_match_requests import SUGGESTION, review_title  # noqa: F401


@pytest.mark.asyncio
async def test_season_zero_prefetches_specials_only():
    coord = _coord()
    await coord._start_tv_subtitle_prefetch(_tv_job(season=0))
    coord._start_subtitle_download.assert_called_once_with(7, "Eureka", 0, 4620)
    coord._start_subtitle_download_all_seasons.assert_not_called()


def _sub(season, episode, name):
    return SimpleNamespace(
        season_number=season, episode_number=episode, file_name=name, files=[{"file_name": name}]
    )


def test_opensubtitles_season_zero_is_used_when_specials_were_asked_for():
    extract = OpenSubtitlesProvider._extract_episode_number
    assert extract(_sub(0, 2, "show.special.srt"), 0) == (2, None)
    # A 0 on a regular-season search still defers to the filename.
    assert extract(_sub(0, 2, "Show.S01E03.srt"), 1) == (3, None)
    assert extract(_sub(1, 4, "x.srt"), 0) == (None, "season")


@pytest.mark.asyncio
async def test_ai_match_runs_for_season_zero(review_title, monkeypatch):  # noqa: F811
    from app.core.curator import curator
    from app.matcher import llm_episode_matcher
    from app.services import config_service, ripping_helpers

    job, title = review_title
    job.detected_title = "Battlestar Galactica"
    job.detected_season = 0
    job.tmdb_id = 1972
    monkeypatch.setattr(
        config_service,
        "get_config",
        AsyncMock(
            return_value=SimpleNamespace(
                ai_episode_matching_enabled=True,
                ai_provider="lmstudio",
                ai_api_key="",
                ai_model="test-model",
                ai_local_base_url="http://localhost:1234/v1",
                tmdb_api_key="test",
            )
        ),
    )
    monkeypatch.setattr(curator, "_ensure_initialized", Mock(return_value=True))
    monkeypatch.setattr(
        curator, "_matcher", SimpleNamespace(transcribe_full=lambda path: "so say we all " * 100)
    )
    monkeypatch.setattr(ripping_helpers, "find_staging_file", lambda *args: Path("test.mkv"))
    match = AsyncMock(return_value=SimpleNamespace(**SUGGESTION))
    monkeypatch.setattr(llm_episode_matcher, "match_episode_via_llm", match)

    outcome = await routes._run_llm_match_for_title(title=title, job=job)

    assert outcome.suggestion == SUGGESTION
    assert match.await_args.kwargs["season"] == 0
