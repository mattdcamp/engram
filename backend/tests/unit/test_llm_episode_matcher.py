"""Tests for the LLM episode matcher."""

import json
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient, MockTransport, Response
from hypothesis import given, settings
from hypothesis import strategies as st


@pytest.fixture
def match_response(monkeypatch):
    from app.matcher import llm_episode_matcher as matcher

    monkeypatch.setattr(
        matcher,
        "season_episodes",
        lambda *args: [
            {"episode_number": 1, "name": "Pilot"},
            {"episode_number": 3, "name": "Cargo"},
        ],
    )

    async def match(raw):
        monkeypatch.setattr(matcher, "complete_json", AsyncMock(return_value=raw))
        return await matcher.match_episode_via_llm(
            transcript="they boarded the freighter and unloaded the cargo " * 30,
            show_name="The Expanse",
            season=1,
            tmdb_show_id="123",
            ai_provider="lmstudio",
            ai_api_key="",
            tmdb_api_key="test",
            ai_model="qwen3-4b",
        )

    return match


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "episode", [0, 2, 99, -1, 1.9, float("nan"), float("inf"), True, "1", None]
)
async def test_rejects_episodes_outside_the_roster_and_nonintegers(match_response, episode):
    assert await match_response({"episode": episode, "confidence": 0.9}) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "confidence", [-0.1, 1.7, float("nan"), float("inf"), float("-inf"), True, "0.9", None]
)
async def test_rejects_invalid_confidence(match_response, confidence):
    assert await match_response({"episode": 1, "confidence": confidence}) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runner_up",
    [
        {"episode": 2, "confidence": 0.5},
        {"episode": 1, "confidence": 0.5},
        {"episode": 3.9, "confidence": 0.5},
        {"episode": True, "confidence": 0.5},
        {"episode": 3, "confidence": 1.7},
        {"episode": 3, "confidence": float("nan")},
        {"episode": 3, "confidence": True},
        {"episode": 3},
        "invalid",
    ],
)
async def test_drops_invalid_runner_up_without_losing_primary(match_response, runner_up):
    result = await match_response({"episode": 1, "confidence": 0.9, "runner_up": runner_up})
    assert result is not None
    assert result.episode == 1
    assert result.runner_up is None


@pytest.mark.asyncio
async def test_accepts_confidence_boundaries_and_valid_runner_up(match_response):
    from app.matcher.llm_episode_matcher import RunnerUp

    result = await match_response(
        {
            "episode": 1,
            "confidence": 1,
            "runner_up": {"episode": 3, "confidence": 0},
        }
    )
    assert result.confidence == 1.0
    assert result.runner_up == RunnerUp(episode=3, confidence=0.0)
    assert await match_response({"episode": 1, "confidence": 0}) is None


@pytest.mark.asyncio
async def test_accepts_and_normalizes_integral_json_numbers(match_response):
    result = await match_response(
        {"episode": 1.0, "confidence": 0.9, "runner_up": {"episode": 3.0, "confidence": 0.1}}
    )
    assert type(result.episode) is int and result.episode == 1
    assert type(result.runner_up.episode) is int and result.runner_up.episode == 3


_json_values = st.recursive(
    st.none() | st.booleans() | st.integers() | st.floats() | st.text(max_size=16),
    lambda children: (
        st.lists(children, max_size=4) | st.dictionaries(st.text(max_size=12), children, max_size=4)
    ),
    max_leaves=12,
)


@settings(max_examples=750, deadline=None)
@given(
    raw=_json_values | st.fixed_dictionaries({"episode": _json_values, "confidence": _json_values}),
    roster=st.sets(st.integers(min_value=0, max_value=50), max_size=12),
)
def test_untrusted_json_cannot_crash_validation_or_produce_nonfinite_saved_scores(raw, roster):
    from app.matcher.llm_episode_matcher import _valid_candidate

    accepted = _valid_candidate(raw, roster)
    assert isinstance(accepted, bool)
    if accepted:
        normalized = {"episode": int(raw["episode"]), "confidence": float(raw["confidence"])}
        # Accepted fields must survive strict JSON serialization used by the API.
        assert json.loads(json.dumps(normalized, allow_nan=False)) == normalized
        assert normalized["episode"] in roster


class TestMatchEpisodeViaLLM:
    @pytest.mark.asyncio
    async def test_happy_path_returns_llm_episode_match(self):
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        synopses = [
            {"episode_number": 1, "name": "Pilot", "overview": "Aliens arrive."},
            {"episode_number": 2, "name": "Cargo", "overview": "A heist on a freighter."},
            {"episode_number": 3, "name": "Echo", "overview": "Mysterious signals."},
        ]
        ai_response = {
            "episode": 2,
            "confidence": 0.91,
            "reasoning": "Mentions of cargo and freighter alignment.",
            "runner_up": {"episode": 1, "confidence": 0.04},
        }

        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=synopses,
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                new=AsyncMock(return_value=ai_response),
            ) as mock_ai,
        ):
            result = await match_episode_via_llm(
                transcript="they boarded the freighter and unloaded the cargo " * 50,
                show_name="The Expanse",
                season=1,
                tmdb_show_id="12345",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )

        from app.matcher.llm_episode_matcher import RunnerUp

        assert result is not None
        assert result.episode == 2
        assert result.confidence == 0.91
        assert result.runner_up == RunnerUp(episode=1, confidence=0.04)
        assert result.model == "gemini-2.5-flash-lite"
        assert mock_ai.await_args.kwargs["max_tokens"] == 4096
        assert mock_ai.await_args.kwargs["timeout"] == 90.0

    @pytest.mark.asyncio
    @pytest.mark.parametrize("provider", ["lmstudio", "ollama"])
    @pytest.mark.parametrize("completion_tokens", [1024, 8192])
    async def test_local_reasoning_output_budget(self, provider, completion_tokens):
        from app.core.errors import AIProviderError
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        def complete(request):
            body = json.loads(request.content)
            # Greedy decoding can loop indefinitely in a local reasoning model.
            finished = "temperature" not in body and body["max_tokens"] >= completion_tokens
            return Response(
                200,
                json={
                    "choices": [
                        {
                            "finish_reason": "stop" if finished else "length",
                            "message": {
                                "content": '{"episode": 2, "confidence": 0.9}' if finished else ""
                            },
                        }
                    ]
                },
            )

        provider_client = AsyncClient(transport=MockTransport(complete))
        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[{"episode_number": 2, "name": "Cargo", "overview": "A heist."}],
            ),
            patch("app.core.ai_client.httpx.AsyncClient", return_value=provider_client),
        ):
            match = match_episode_via_llm(
                transcript="they unloaded the cargo from the freighter " * 30,
                show_name="The Expanse",
                season=1,
                tmdb_show_id="12345",
                ai_provider=provider,
                ai_api_key="",
                tmdb_api_key="t",
                ai_model="qwen3-4b-thinking",
                raise_on_error=True,
            )
            if completion_tokens > 4096:
                with pytest.raises(AIProviderError) as exc_info:
                    await match
                assert exc_info.value.code == "response_truncated"
            else:
                result = await match
                assert result is not None
                assert result.episode == 2

    @pytest.mark.asyncio
    async def test_confidence_zero_returns_none(self):
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        synopses = [{"episode_number": 1, "name": "X", "overview": "y"}]
        ai_response = {
            "episode": 0,
            "confidence": 0.0,
            "reasoning": "wrong show",
            "runner_up": None,
        }

        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=synopses,
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                new=AsyncMock(return_value=ai_response),
            ),
        ):
            result = await match_episode_via_llm(
                transcript="x" * 600,
                show_name="X",
                season=1,
                tmdb_show_id="1",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )

        assert result is None

    @pytest.mark.asyncio
    async def test_short_transcript_returns_none(self):
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[{"episode_number": 1, "name": "X", "overview": "y"}],
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                new=AsyncMock(return_value={"episode": 1, "confidence": 0.9}),
            ) as mock_ai,
        ):
            result = await match_episode_via_llm(
                transcript="too short",
                show_name="X",
                season=1,
                tmdb_show_id="1",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )

        assert result is None
        mock_ai.assert_not_called()

    @pytest.mark.asyncio
    async def test_no_synopses_returns_none(self):
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[],
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                new=AsyncMock(return_value={"episode": 1, "confidence": 0.9}),
            ) as mock_ai,
        ):
            result = await match_episode_via_llm(
                transcript="x" * 600,
                show_name="X",
                season=1,
                tmdb_show_id="1",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )

        assert result is None
        mock_ai.assert_not_called()

    @pytest.mark.asyncio
    async def test_ai_returns_none(self):
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[{"episode_number": 1, "name": "X", "overview": "y"}],
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                new=AsyncMock(return_value=None),
            ),
        ):
            result = await match_episode_via_llm(
                transcript="x" * 600,
                show_name="X",
                season=1,
                tmdb_show_id="1",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )
        assert result is None

    @pytest.mark.asyncio
    async def test_malformed_response_returns_none(self):
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[{"episode_number": 1, "name": "X", "overview": "y"}],
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                new=AsyncMock(return_value={"reasoning": "oops"}),  # missing episode/confidence
            ),
        ):
            result = await match_episode_via_llm(
                transcript="x" * 600,
                show_name="X",
                season=1,
                tmdb_show_id="1",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )
        assert result is None


class TestMatchEpisodeViaLlmRaiseOnError:
    @pytest.mark.asyncio
    async def test_raise_on_error_propagates_aiprovidererror(self):
        from unittest.mock import AsyncMock, patch

        from app.core.errors import AIProviderError
        from app.matcher.llm_episode_matcher import match_episode_via_llm

        transcript = "the detective examined the case file carefully " * 20  # >500 chars
        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[{"episode_number": 1, "name": "Pilot", "overview": "x"}],
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                AsyncMock(side_effect=AIProviderError("boom")),
            ) as mock_cj,
        ):
            with pytest.raises(AIProviderError):
                await match_episode_via_llm(
                    transcript=transcript,
                    show_name="X",
                    season=1,
                    tmdb_show_id="123",
                    ai_provider="gemini",
                    ai_api_key="k",
                    tmdb_api_key="t",
                    raise_on_error=True,
                )
        assert mock_cj.await_args.kwargs["raise_on_error"] is True

    @pytest.mark.asyncio
    async def test_default_threads_false_and_returns_none(self):
        from unittest.mock import AsyncMock, patch

        from app.matcher.llm_episode_matcher import match_episode_via_llm

        transcript = "the detective examined the case file carefully " * 20
        with (
            patch(
                "app.matcher.llm_episode_matcher.season_episodes",
                return_value=[{"episode_number": 1, "name": "Pilot", "overview": "x"}],
            ),
            patch(
                "app.matcher.llm_episode_matcher.complete_json",
                AsyncMock(return_value=None),
            ) as mock_cj,
        ):
            result = await match_episode_via_llm(
                transcript=transcript,
                show_name="X",
                season=1,
                tmdb_show_id="123",
                ai_provider="gemini",
                ai_api_key="k",
                tmdb_api_key="t",
            )
        assert result is None
        assert mock_cj.await_args.kwargs["raise_on_error"] is False


# --- evidence mode (ai_match_evidence setting) -------------------------------

_EVIDENCE_TRANSCRIPT = (
    "the water tanks blew and we lost most of the supply. " * 10
    + "boomer found ice on the moon, there is water down there. " * 10
)


@pytest.fixture
def evidence_match(monkeypatch):
    from app.matcher import llm_episode_matcher as matcher

    roster = [
        {"episode_number": 1, "name": "33", "overview": "The fleet jumps every 33 minutes."},
        {"episode_number": 2, "name": "Water", "overview": "Sabotage destroys the water tanks."},
        {"episode_number": 3, "name": "Bastille Day", "overview": "Prisoners mine ice."},
    ]
    monkeypatch.setattr(matcher, "season_episodes", lambda *args: roster)

    async def match(raw, *, evidence_mode=True):
        mock = AsyncMock(return_value=raw)
        monkeypatch.setattr(matcher, "complete_json", mock)
        result = await matcher.match_episode_via_llm(
            transcript=_EVIDENCE_TRANSCRIPT,
            show_name="Battlestar Galactica",
            season=1,
            tmdb_show_id="1972",
            ai_provider="anthropic",
            ai_api_key="k",
            tmdb_api_key="t",
            evidence_mode=evidence_mode,
        )
        return result, mock.await_args.kwargs

    return match


@pytest.mark.asyncio
async def test_evidence_mode_checks_each_quote_against_the_transcript(evidence_match):
    result, kwargs = await evidence_match(
        {
            "evidence": [
                {"quote": "The water tanks blew, and we lost most of the supply!", "episode": 2},
                {"quote": "the cylons poisoned the reservoir", "episode": 2},
                {"quote": "water", "episode": 2},
            ],
            "reasoning": "Tanks destroyed, water found on a moon.",
            "episode": 2,
            "confidence": 0.9,
            "runner_up": {"episode": 3, "confidence": 0.05},
        }
    )
    assert result is not None
    assert result.episode == 2
    assert result.confidence == 0.9
    # Case and punctuation may differ; wording may not; one word is too generic.
    assert [e.verified for e in result.evidence] == [True, False, False]
    assert '"evidence"' in kwargs["prompt"]
    assert kwargs["schema"]["required"] == ["evidence", "episode", "confidence"]


@pytest.mark.asyncio
async def test_evidence_mode_caps_a_pick_without_a_real_quote(evidence_match):
    from app.matcher.llm_episode_matcher import UNVERIFIED_CONFIDENCE_CAP

    result, _ = await evidence_match(
        {
            "evidence": [
                {"quote": "starbuck crashed on the moon", "episode": 3},
                # Real, but it supports a different episode than the pick.
                {"quote": "the water tanks blew", "episode": 2},
            ],
            "episode": 3,
            "confidence": 0.97,
        }
    )
    assert result is not None
    assert result.confidence == UNVERIFIED_CONFIDENCE_CAP


@pytest.mark.asyncio
async def test_evidence_mode_unsure_answer_is_no_match(evidence_match):
    result, _ = await evidence_match(
        {
            "evidence": [{"quote": "the water tanks blew", "episode": 2}],
            "episode": None,
            "confidence": 0.4,
        }
    )
    assert result is None


@pytest.mark.asyncio
async def test_evidence_mode_drops_malformed_evidence(evidence_match):
    result, _ = await evidence_match(
        {
            "evidence": [
                "not an object",
                {"quote": "the water tanks blew", "episode": 9},
                {"quote": "", "episode": 2},
                {"quote": "the water tanks blew", "episode": True},
                {"quote": "boomer found ice on the moon", "episode": 2},
            ],
            "episode": 2,
            "confidence": 0.8,
        }
    )
    assert result is not None
    assert [(e.quote, e.verified) for e in result.evidence] == [
        ("boomer found ice on the moon", True)
    ]


@pytest.mark.asyncio
async def test_default_mode_keeps_the_original_prompt_and_order(evidence_match):
    from app.matcher.llm_episode_matcher import RESPONSE_SCHEMA, suggestion_to_dict

    result, kwargs = await evidence_match(
        {"episode": 2, "confidence": 0.9, "reasoning": "Water."}, evidence_mode=False
    )
    assert kwargs["schema"] is RESPONSE_SCHEMA
    prompt = kwargs["prompt"]
    assert prompt.index('"33"') < prompt.index('"Water"') < prompt.index('"Bastille Day"')
    assert result is not None and result.evidence is None
    assert "evidence" not in suggestion_to_dict(result)


@pytest.mark.asyncio
async def test_suggestion_dict_carries_checked_evidence(evidence_match):
    from app.matcher.llm_episode_matcher import suggestion_to_dict

    result, _ = await evidence_match(
        {
            "evidence": [{"quote": "the water tanks blew", "episode": 2}],
            "episode": 2,
            "confidence": 0.8,
            "runner_up": {"episode": 3, "confidence": 0.1},
        }
    )
    data = suggestion_to_dict(result)
    assert data["evidence"] == [{"quote": "the water tanks blew", "episode": 2, "verified": True}]
    assert data["runner_up"] == {"episode": 3, "confidence": 0.1}
    assert data["model"] == "claude-haiku-4-5-20251001"


# --- a long file that may hold several episodes --------------------------------

_DOUBLE_TRANSCRIPT = (
    "some guys got left behind by the motorcade in indiana. " * 10
    + "i need you to staff the president for the day. " * 10
)


@pytest.fixture
def long_file_match(monkeypatch):
    from app.matcher import llm_episode_matcher as matcher

    roster = [
        {"episode_number": 1, "name": "20 Hours in America (1)", "runtime": 43},
        {"episode_number": 2, "name": "20 Hours in America (2)", "runtime": 43},
        {"episode_number": 3, "name": "College Kids", "runtime": 44},
        {"episode_number": 5, "name": "Debate Camp", "runtime": 43},
    ]
    monkeypatch.setattr(matcher, "season_episodes", lambda *args: roster)

    async def match(raw, *, seconds=5078, evidence_mode=False):
        mock = AsyncMock(return_value=raw)
        monkeypatch.setattr(matcher, "complete_json", mock)
        result = await matcher.match_episode_via_llm(
            transcript=_DOUBLE_TRANSCRIPT,
            show_name="The West Wing",
            season=4,
            tmdb_show_id="688",
            ai_provider="anthropic",
            ai_api_key="k",
            tmdb_api_key="t",
            evidence_mode=evidence_mode,
            file_duration_seconds=seconds,
        )
        return result, mock.await_args.kwargs

    return match


@pytest.mark.asyncio
async def test_a_double_length_file_can_be_answered_with_two_episodes(long_file_match):
    from app.matcher.llm_episode_matcher import (
        RESPONSE_SCHEMA,
        suggested_episodes,
        suggestion_to_dict,
    )

    result, kwargs = await long_file_match(
        {
            "episode": 1,
            "through_episode": 2,
            "confidence": 0.9,
            "runner_up": {"episode": 2, "confidence": 0.4},
        }
    )
    assert result is not None
    assert (result.episode, result.through_episode) == (1, 2)
    # The second half of the file is not an alternative to the whole of it.
    assert result.runner_up is None
    assert "This file runs 85 minutes" in kwargs["prompt"]
    assert "about 43" in kwargs["prompt"]
    assert "up to 2 consecutive episodes" in kwargs["prompt"]
    assert "through_episode" in kwargs["schema"]["properties"]
    assert "through_episode" not in RESPONSE_SCHEMA["properties"]
    data = suggestion_to_dict(result)
    assert data["through_episode"] == 2
    assert suggested_episodes(data) == [1, 2]


@pytest.mark.asyncio
@pytest.mark.parametrize("seconds", [2635, None, 0])
async def test_an_ordinary_file_is_asked_the_ordinary_question(long_file_match, seconds):
    from app.matcher.llm_episode_matcher import RESPONSE_SCHEMA, suggestion_to_dict

    result, kwargs = await long_file_match(
        {"episode": 1, "through_episode": 2, "confidence": 0.9}, seconds=seconds
    )
    assert "This file runs" not in kwargs["prompt"]
    assert kwargs["schema"] is RESPONSE_SCHEMA
    # A run nobody asked about is ignored.
    assert result is not None and result.through_episode is None
    assert "through_episode" not in suggestion_to_dict(result)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "through",
    [
        1,  # not past the first episode
        0,
        3,  # three episodes do not fit in a file two episodes long
        99,
        2.5,
        True,
        "2",
        None,
    ],
)
async def test_a_run_that_cannot_be_right_leaves_the_one_episode_pick(long_file_match, through):
    result, _ = await long_file_match({"episode": 1, "through_episode": through, "confidence": 0.9})
    assert result is not None
    assert (result.episode, result.through_episode) == (1, None)


@pytest.mark.asyncio
async def test_a_run_must_stay_on_the_roster(long_file_match):
    # Episode 4 is not on the roster, so "3 through 5" is not a run of this season's episodes.
    result, _ = await long_file_match(
        {"episode": 3, "through_episode": 5, "confidence": 0.9}, seconds=3 * 43 * 60
    )
    assert result is not None
    assert (result.episode, result.through_episode) == (3, None)


@pytest.mark.asyncio
async def test_evidence_mode_keeps_a_run_only_with_a_quote_past_its_first_episode(long_file_match):
    backed, kwargs = await long_file_match(
        {
            "evidence": [
                {"quote": "left behind by the motorcade in indiana", "episode": 1},
                {"quote": "i need you to staff the president", "episode": 2},
            ],
            "episode": 1,
            "through_episode": 2,
            "confidence": 0.9,
        },
        evidence_mode=True,
    )
    assert "quote at least one line from each episode" in kwargs["prompt"]
    assert backed is not None and backed.through_episode == 2
    assert backed.confidence == 0.9

    unbacked, _ = await long_file_match(
        {
            "evidence": [
                {"quote": "left behind by the motorcade in indiana", "episode": 1},
                {"quote": "a line nobody says in this file", "episode": 2},
            ],
            "episode": 1,
            "through_episode": 2,
            "confidence": 0.9,
        },
        evidence_mode=True,
    )
    assert unbacked is not None
    assert (unbacked.episode, unbacked.through_episode) == (1, None)


def test_suggested_episodes_reads_a_stored_suggestion():
    from app.matcher.llm_episode_matcher import suggested_episodes

    assert suggested_episodes({"episode": 3}) == [3]
    assert suggested_episodes({"episode": 1, "through_episode": 3}) == [1, 2, 3]
    assert suggested_episodes({"episode": 3, "through_episode": 3}) == [3]
    assert suggested_episodes({"episode": 3, "through_episode": 1}) == [3]
    assert suggested_episodes({"episode": 1, "through_episode": 40}) == [1]
    assert suggested_episodes({"episode": "three"}) is None
    assert suggested_episodes(None) is None
