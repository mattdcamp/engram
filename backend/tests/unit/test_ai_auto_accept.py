"""A confident, quote-backed AI pick settles a title without review (ai_auto_accept)."""

import importlib
import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.matcher.llm_episode_matcher import auto_accept_episode
from app.models import DiscTitle
from app.models.app_config import AppConfig
from app.models.disc_job import TitleState
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_match_source import _episode_mapping, _make_coordinator, _seed_job_and_title

config_service_module = importlib.import_module("app.services.config_service")


def _suggestion(**overrides) -> dict:
    data = {
        "episode": 2,
        "confidence": 0.95,
        "reasoning": "Water.",
        "runner_up": {"episode": 3, "confidence": 0.02},
        "model": "claude-opus-5-5",
        "evidence": [{"quote": "the water tanks blew", "episode": 2, "verified": True}],
    }
    data.update(overrides)
    return data


# --- the rule -----------------------------------------------------------------


def test_accepts_a_confident_quote_backed_pick():
    assert auto_accept_episode(_suggestion()) == 2
    assert auto_accept_episode(_suggestion(runner_up=None)) == 2


@pytest.mark.parametrize(
    "overrides",
    [
        {"confidence": 0.89},
        {"confidence": 1.2},
        {"confidence": True},
        {"episode": True},
        {"episode": 2.0},
        {"runner_up": {"episode": 3, "confidence": 0.11}},
        {"runner_up": {"episode": 3}},
        {"runner_up": "E03"},
        {"evidence": []},
        {"evidence": [{"quote": "the water tanks blew", "episode": 2, "verified": False}]},
        {"evidence": [{"quote": "the water tanks blew", "episode": 3, "verified": True}]},
    ],
)
def test_refuses_anything_short_of_the_bar(overrides):
    assert auto_accept_episode(_suggestion(**overrides)) is None


def test_refuses_a_suggestion_made_without_evidence_mode():
    suggestion = _suggestion()
    del suggestion["evidence"]
    assert auto_accept_episode(suggestion) is None
    assert auto_accept_episode(None) is None


# --- the coordinator --------------------------------------------------------------


@pytest.fixture
def auto_accept_on(monkeypatch):
    def install(enabled: bool = True):
        cfg = AppConfig(ai_auto_accept=enabled)

        async def _cfg():
            return cfg

        monkeypatch.setattr(config_service_module, "get_config", _cfg)

    install()
    return install


async def _match_low_confidence(
    monkeypatch, suggestion, *, mapping=None, advisory=False, sibling_episode=None
) -> DiscTitle:
    mc_mod = importlib.import_module("app.services.matching_coordinator")
    job, title = await _seed_job_and_title()
    if sibling_episode:
        async with _unit_session_factory() as session:
            session.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=1,
                    duration_seconds=2400,
                    file_size_bytes=1024**3,
                    state=TitleState.MATCHED,
                    matched_episode=sibling_episode,
                )
            )
            await session.commit()

    result = MagicMock()
    result.episode_code = "S01E07"
    result.confidence = 0.41
    result.needs_review = True
    result.match_details = {"score": 0.41, "llm_suggestion": suggestion}
    curator = MagicMock()
    curator.match_single_file = AsyncMock(return_value=result)
    monkeypatch.setattr(mc_mod, "episode_curator", curator)

    mappings = {job.id: [mapping]} if mapping is not None else {}
    coordinator = _make_coordinator(monkeypatch, discdb_mappings=mappings)
    await coordinator._match_single_file_inner(
        job.id, title.id, Path("/tmp/staging/test/title_t00.mkv"), advisory=advisory
    )
    async with _unit_session_factory() as session:
        return await session.get(DiscTitle, title.id)


@pytest.mark.asyncio
async def test_confident_ai_pick_is_matched_without_review(monkeypatch, auto_accept_on):
    title = await _match_low_confidence(monkeypatch, _suggestion())
    assert title.state == TitleState.MATCHED
    assert title.matched_episode == "S01E02"
    assert title.match_confidence == 0.95
    assert title.match_source == "ai_llm"
    assert json.loads(title.match_details)["ai_auto_accepted"] is True


@pytest.mark.asyncio
async def test_setting_off_keeps_the_title_in_review(monkeypatch, auto_accept_on):
    auto_accept_on(False)
    title = await _match_low_confidence(monkeypatch, _suggestion())
    assert title.state == TitleState.REVIEW
    assert title.match_source is None


@pytest.mark.asyncio
async def test_weak_ai_pick_stays_in_review(monkeypatch, auto_accept_on):
    title = await _match_low_confidence(monkeypatch, _suggestion(confidence=0.7))
    assert title.state == TitleState.REVIEW


@pytest.mark.asyncio
async def test_a_contradicting_disc_mapping_keeps_review(monkeypatch, auto_accept_on, caplog):
    # With the DiscDB disc-order fallback out of the way, the title's mapping
    # still vetoes an AI pick that names another episode.
    mc_mod = importlib.import_module("app.services.matching_coordinator")
    monkeypatch.setattr(mc_mod, "DISCDB_FALLBACK_ASR_FLOOR", 0.0)
    title = await _match_low_confidence(monkeypatch, _suggestion(), mapping=_episode_mapping(5))
    assert title.state == TitleState.REVIEW
    assert "TheDiscDB maps the title to S01E05" in caplog.text


@pytest.mark.asyncio
async def test_an_agreeing_disc_mapping_allows_the_pick(monkeypatch, auto_accept_on):
    mc_mod = importlib.import_module("app.services.matching_coordinator")
    monkeypatch.setattr(mc_mod, "DISCDB_FALLBACK_ASR_FLOOR", 0.0)
    title = await _match_low_confidence(monkeypatch, _suggestion(), mapping=_episode_mapping(2))
    assert title.state == TitleState.MATCHED
    assert title.match_source == "ai_llm"
    details = json.loads(title.match_details)
    assert "discdb_disagreement" not in details
    assert "error" not in details


@pytest.mark.asyncio
async def test_an_episode_another_track_holds_keeps_review(monkeypatch, auto_accept_on):
    title = await _match_low_confidence(monkeypatch, _suggestion(), sibling_episode="S01E02")
    assert title.state == TitleState.REVIEW


@pytest.mark.asyncio
async def test_a_manual_rematch_is_never_auto_accepted(monkeypatch, auto_accept_on):
    title = await _match_low_confidence(monkeypatch, _suggestion(), advisory=True)
    assert title.state == TitleState.REVIEW


def test_refuses_a_file_the_ai_said_holds_several_episodes():
    assert auto_accept_episode(_suggestion(through_episode=3)) is None
