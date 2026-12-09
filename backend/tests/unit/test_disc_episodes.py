"""The episodes printed on a disc narrow matching to those episodes."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from app.api import routes
from app.core.curator import curator as episode_curator
from app.core.disc_episodes import (
    current_disc_episodes,
    describe_disc_episodes,
    disc_episodes_context,
    encode_disc_episodes,
    job_disc_episodes,
    parse_disc_episodes,
)
from app.matcher.episode_identification import RangeFilteredMatcher, select_chunk_vote
from app.models import DiscJob, JobState
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_matching_coordinator import _make_coord, _seed

# --- the stored range ---------------------------------------------------------


def test_range_round_trips_and_reads_safely():
    assert parse_disc_episodes(encode_disc_episodes(5, 8)) == frozenset({5, 6, 7, 8})
    assert parse_disc_episodes(None) is None
    assert parse_disc_episodes("not json") is None
    assert parse_disc_episodes('{"a": 1}') is None
    assert parse_disc_episodes("[]") is None
    assert parse_disc_episodes('[3, "x", -1, true]') == frozenset({3})


def test_range_applies_only_with_a_known_season():
    raw = encode_disc_episodes(1, 2)
    assert job_disc_episodes(SimpleNamespace(detected_season=0, disc_episodes_json=raw)) == {1, 2}
    assert job_disc_episodes(SimpleNamespace(detected_season=None, disc_episodes_json=raw)) is None
    assert job_disc_episodes(None) is None


def test_range_label():
    assert describe_disc_episodes(frozenset({5, 6, 7, 8})) == "E05-E08"
    assert describe_disc_episodes(frozenset({3})) == "E03"
    assert describe_disc_episodes(frozenset({1, 3})) == "E01, E03"
    assert describe_disc_episodes(None) is None


def test_context_is_unset_by_default_and_restored():
    assert current_disc_episodes() is None
    with disc_episodes_context(frozenset({2})):
        assert current_disc_episodes() == {2}
    assert current_disc_episodes() is None


# --- subtitle matcher -----------------------------------------------------------


class _Inner:
    is_prepared = True
    ref_file_order = ["a", "b", "c"]

    def __init__(self, results):
        self.results = results

    def match(self, text):
        return list(self.results)


def test_chunk_votes_only_among_the_disc_episodes():
    inner = _Inner([("S01E05", 0.30), ("S01E09", 0.29), ("S01E06", 0.10)])
    view = RangeFilteredMatcher(inner, frozenset({5, 6}))
    # Episode 9 (another disc) no longer stands in the way of the margin.
    assert view.match("x") == [("S01E05", 0.30), ("S01E06", 0.10)]
    assert select_chunk_vote(view.match("x"), floor=0.05, ratio=1.5) == ("S01E05", 0.30)
    assert view.is_prepared and view.ref_file_order == ["a", "b", "c"]


def test_chunk_whose_best_match_is_off_the_disc_abstains():
    inner = _Inner([("/refs/Show - S01E09.srt", 0.40), ("/refs/Show - S01E05.srt", 0.10)])
    view = RangeFilteredMatcher(inner, frozenset({5, 6}))
    assert view.match("x") == []
    assert select_chunk_vote(view.match("x")) is None


# --- fingerprint prepass ----------------------------------------------------------


@pytest.mark.asyncio
async def test_fingerprint_windows_off_the_disc_do_not_vote(tmp_path):
    from app.matcher.chromaprint_matcher import ChromaprintMatcher, identify_episode_chromaprint
    from tests.unit.test_chromaprint_matcher import _pack

    class FakeMatcher:
        chunk_duration = 30
        skip_initial_duration = 90

        def extract_audio_chunk(self, mkv, start, duration=None):
            return tmp_path / f"chunk_{start}.wav"

    class FakeExtractor:
        async def extract(self, wav_path):
            from app.matcher.chromaprint_extractor import ChromaprintResult

            return ChromaprintResult(
                hashes=list(range(100, 340)), duration_seconds=30.0, fpcalc_version="t"
            )

    def run():
        cm = ChromaprintMatcher(
            tmdb_id=42,
            server_url="https://s",
            pack_cache=type(
                "C", (), {"has": lambda self, t: True, "load": lambda self, t: _pack()}
            )(),
        )
        return identify_episode_chromaprint(
            matcher=FakeMatcher(),
            video_file=str(tmp_path / "v.mkv"),
            season_number=1,
            chromaprint_matcher=cm,
            extractor=FakeExtractor(),
            video_duration=1800.0,
            num_points=6,
        )

    # The pack classifies every window as S01E01.
    with disc_episodes_context(frozenset({1, 2})):
        assert (await run())["episode"] == 1
    with disc_episodes_context(frozenset({2, 3})):
        assert await run() is None


# --- AI matcher -------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ai_is_offered_only_the_disc_episodes(monkeypatch):
    from app.matcher import llm_episode_matcher as matcher

    roster = [
        {"episode_number": n, "name": f"Ep {n}", "overview": f"Synopsis {n}"} for n in range(1, 9)
    ]
    monkeypatch.setattr(matcher, "season_episodes", lambda *args: roster)
    complete = AsyncMock(
        return_value={"episode": 6, "confidence": 0.8, "reasoning": "r", "runner_up": None}
    )
    monkeypatch.setattr(matcher, "complete_json", complete)

    with disc_episodes_context(frozenset({5, 6})):
        result = await matcher.match_episode_via_llm(
            transcript="dialogue " * 200,
            show_name="Show",
            season=1,
            tmdb_show_id="1",
            ai_provider="anthropic",
            ai_api_key="k",
            tmdb_api_key="t",
        )

    prompt = json.dumps(complete.await_args.kwargs)
    assert "Synopsis 5" in prompt and "Synopsis 6" in prompt
    assert "Synopsis 4" not in prompt and "Synopsis 7" not in prompt
    assert result.episode == 6


# --- coordinator, retry and API ---------------------------------------------------


@pytest.mark.asyncio
async def test_matching_runs_with_the_jobs_range_bound(monkeypatch, tmp_path):
    monkeypatch.setattr(
        "app.services.config_service.get_config",
        AsyncMock(
            return_value=SimpleNamespace(
                ai_episode_matching_enabled=True,
                ai_api_key="k",
                ai_provider="anthropic",
                ai_local_base_url="",
            )
        ),
    )
    seen = []

    async def suggest(*args, **kwargs):
        seen.append(current_disc_episodes())
        return None

    monkeypatch.setattr(episode_curator, "suggest_episode_via_llm", suggest)
    coord = _make_coord()
    async with _unit_session_factory() as session:
        job, title = await _seed(session)
        job.subtitle_status = "failed"
        job.disc_episodes_json = encode_disc_episodes(3, 4)
        session.add(job)
        await session.commit()
        job_id, title_id = job.id, title.id

    await coord._run_match_single_file(job_id, title_id, tmp_path / "x.mkv")

    assert seen == [frozenset({3, 4})]
    assert current_disc_episodes() is None


@pytest.mark.asyncio
async def test_a_typed_range_keeps_the_season_from_the_cross_season_retry(monkeypatch):
    from app.services import finalization_coordinator as fc

    coord = fc.FinalizationCoordinator.__new__(fc.FinalizationCoordinator)
    coord._rematch_title = Mock()
    coord._season_retries = set()
    detect = Mock(return_value=True)
    monkeypatch.setattr(fc, "_detect_wrong_season", detect)
    job = SimpleNamespace(id=1, detected_season=1, disc_episodes_json="[1, 2]")

    assert await coord._maybe_retry_across_seasons(None, job, []) is False
    detect.assert_not_called()


def test_request_needs_a_sane_range():
    assert routes.DiscEpisodesRequest(first=5, last=8).last == 8
    assert routes.DiscEpisodesRequest().first is None
    for bad in (
        {"first": 5},
        {"first": 8, "last": 5},
        {"first": 1, "last": 99},
        {"first": -1, "last": 2},
    ):
        with pytest.raises(ValidationError):
            routes.DiscEpisodesRequest(**bad)


@pytest.mark.asyncio
async def test_set_and_clear_the_range(monkeypatch):
    from app.api import websocket

    sent = []
    monkeypatch.setattr(websocket.manager, "broadcast", AsyncMock(side_effect=sent.append))
    async with _unit_session_factory() as session:
        job, _title = await _seed(session)
        out = await routes.set_disc_episodes(
            routes.DiscEpisodesRequest(first=5, last=8), job=job, session=session
        )
        assert out == {"disc_episodes_json": "[5, 6, 7, 8]", "label": "E05-E08"}
        assert sent[-1] == {
            "type": "job_update",
            "job_id": job.id,
            "disc_episodes_json": "[5, 6, 7, 8]",
        }

        out = await routes.set_disc_episodes(routes.DiscEpisodesRequest(), job=job, session=session)
        assert out["disc_episodes_json"] is None
        assert sent[-1]["disc_episodes_json"] == ""
        assert (await session.get(DiscJob, job.id)).disc_episodes_json is None


@pytest.mark.asyncio
async def test_range_is_refused_on_a_finished_or_movie_job(monkeypatch):
    from fastapi import HTTPException

    from app.models.disc_job import ContentType

    async with _unit_session_factory() as session:
        job, _title = await _seed(session)
        job.state = JobState.COMPLETED
        with pytest.raises(HTTPException):
            await routes.set_disc_episodes(
                routes.DiscEpisodesRequest(first=1, last=2), job=job, session=session
            )
        job.state = JobState.RIPPING
        job.content_type = ContentType.MOVIE
        with pytest.raises(HTTPException):
            await routes.set_disc_episodes(
                routes.DiscEpisodesRequest(first=1, last=2), job=job, session=session
            )
