"""A half-season box set's "S45" label (Season 4.5) names TMDB season 4.

Battlestar Galactica's "Season 4.5" discs are labelled ``BSG_S45_D1``/``D2``. The
label parser reads that as season 45, which the show does not have, so the
subtitle download found nothing and every track fell back to the AI guess. The
label is read as the whole season only when the show lacks the parsed season
but has its leading digit.
"""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.analyst import (
    DiscAnalyst,
    TitleInfo,
    could_be_half_season_label,
    half_season_from_label,
)
from app.core.tmdb_classifier import TmdbSignal
from app.models.disc_job import ContentType


@pytest.mark.parametrize(
    "label_season,season_count,expected",
    [
        (45, 4, 4),  # Battlestar Galactica Season 4.5
        (25, 3, 2),
        (45, 50, None),  # the show really has a season 45
        (45, 45, None),
        (45, 3, None),  # no season 4 either: keep the label's reading
        (44, 4, None),  # not the half-season shape
        (5, 4, None),
        (105, 20, None),
        (45, 0, None),  # season count unknown
    ],
)
def test_half_season_from_label(label_season, season_count, expected):
    assert half_season_from_label(label_season, season_count) == expected


def test_could_be_half_season_label_is_shape_only():
    assert could_be_half_season_label(45)
    assert could_be_half_season_label(15)
    assert not could_be_half_season_label(5)
    assert not could_be_half_season_label(44)
    assert not could_be_half_season_label(105)


def _tv_titles(count: int = 5, duration: int = 2630) -> list[TitleInfo]:
    return [
        TitleInfo(index=i, duration_seconds=duration, size_bytes=int(7e9), chapter_count=5)
        for i in range(count)
    ]


async def _classify(volume_label: str, season_count: int):
    """Run the classification pipeline for a TV label; return (analysis, mocks)."""
    from app.models.app_config import AppConfig
    from app.services.identification_coordinator import IdentificationCoordinator

    coordinator = IdentificationCoordinator.__new__(IdentificationCoordinator)
    analyst = DiscAnalyst()
    analyst.set_config(AppConfig())
    coordinator._analyst = analyst
    coordinator._get_discdb_mappings = MagicMock(return_value=[])
    coordinator._set_discdb_mappings = MagicMock()

    mock_config = MagicMock()
    mock_config.tmdb_api_key = "fake-key"
    mock_config.ai_identification_enabled = False
    mock_config.ai_api_key = None
    mock_config.discdb_enabled = False
    mock_config.analyst_movie_min_duration = 80 * 60
    mock_config.analyst_tv_duration_variance = 2 * 60
    mock_config.analyst_tv_min_cluster_size = 3
    mock_config.analyst_tv_min_duration = 18 * 60
    mock_config.analyst_tv_max_duration = 70 * 60
    mock_config.analyst_movie_dominance_threshold = 0.6

    signal = TmdbSignal(
        content_type=ContentType.TV,
        confidence=0.9,
        tmdb_id=1972,
        tmdb_name="Battlestar Galactica",
    )

    job = MagicMock()
    job.volume_label = volume_label
    job.detected_season = None
    job.content_hash = None
    job.discdb_slug = None
    job.discdb_disc_slug = None
    job.discdb_mappings_json = None
    job.play_all_indices_json = None

    count = MagicMock(return_value=season_count)
    runtimes = MagicMock(return_value=[])
    with (
        patch("app.services.config_service.get_config", new=AsyncMock(return_value=mock_config)),
        patch("app.core.features.DISCDB_LOOKUP_ENABLED", False),
        patch("app.core.tmdb_classifier.classify_from_tmdb", return_value=signal),
        patch("app.matcher.tmdb_client.get_number_of_seasons", count),
        patch("app.matcher.tmdb_client.fetch_season_episode_runtimes", runtimes),
    ):
        analysis = await coordinator._run_classification(
            job, job_id=1, titles=_tv_titles(), session=AsyncMock()
        )
    return analysis, count, runtimes


@pytest.mark.asyncio
async def test_half_season_label_resolves_to_the_whole_season():
    analysis, count, runtimes = await _classify("BSG_S45_D2", season_count=4)

    assert analysis.detected_season == 4
    count.assert_called_once_with("1972")
    # Expected runtimes come from the real season too.
    assert runtimes.call_args.args[1] == 4


@pytest.mark.asyncio
async def test_a_show_with_45_seasons_keeps_season_45():
    analysis, count, runtimes = await _classify("BSG_S45_D2", season_count=50)

    assert analysis.detected_season == 45
    assert runtimes.call_args.args[1] == 45


@pytest.mark.asyncio
async def test_an_ordinary_label_season_costs_no_season_count_lookup():
    analysis, count, _ = await _classify("BSG_S4_D2", season_count=4)

    assert analysis.detected_season == 4
    count.assert_not_called()


@pytest.mark.asyncio
async def test_a_failed_season_count_lookup_keeps_the_label_season():
    from app.services.identification_coordinator import IdentificationCoordinator

    coordinator = IdentificationCoordinator.__new__(IdentificationCoordinator)
    with patch(
        "app.matcher.tmdb_client.get_number_of_seasons", side_effect=RuntimeError("offline")
    ):
        assert await coordinator._half_season_from_label(1, "BSG_S45_D2", 45, 1972) is None
