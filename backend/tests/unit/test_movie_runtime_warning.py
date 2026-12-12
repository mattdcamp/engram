"""``warn_movie_runtime_mismatch``: hold a movie whose feature is far from TMDB's runtime.

Job 64: the Deathly Hallows Part 1 disc (feature 146 min) was identified as Part 2,
which runs 130 min on TMDB, and was filed under Part 2's name. With the setting on,
the movie is held for review with the lengths spelled out before anything moves.
"""

import importlib

import pytest

from app.core.movie_runtime import runtime_mismatch, runtime_warning_text
from app.models import DiscJob, JobState
from app.services.job_manager import MOVIE_ALWAYS_REVIEW_REASON, MOVIE_RUNTIME_REVIEW_REASON
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_movie_always_review import (
    _finalize,
    _job,
    _organize_ok,
    _seed,
    _titles,
    cfg,  # noqa: F401 (pytest fixture)
)
from tests.unit.test_movie_review_conflict import (
    _patch_session_and_ws,  # noqa: F401 (autouse fixture)
    job_manager_module,  # noqa: F401 (pytest fixture)
)

tmdb_client_module = importlib.import_module("app.matcher.tmdb_client")

PART_2 = "Harry Potter and the Deathly Hallows: Part 2"


class TestRuntimeMismatch:
    def test_deathly_hallows_part_1_disc_against_part_2(self):
        assert runtime_mismatch(8765, 130) == 16

    @pytest.mark.parametrize(
        "feature_min,runtime,expected",
        [
            (130, 130, None),
            # 130 min: 5% is 6.5 min, so 6 either way passes and 7 warns.
            (124, 130, None),
            (123, 130, -7),
            (136, 130, None),
            (137, 130, 7),
            # 90 min: 5% is 4.5 min, so the 5-minute floor applies.
            (85, 90, None),
            (84, 90, -6),
            (95, 90, None),
            (96, 90, 6),
            # 180 min: 5% is 9 min.
            (189, 180, None),
            (190, 180, 10),
            (171, 180, None),
            (170, 180, -10),
        ],
    )
    def test_window(self, feature_min, runtime, expected):
        assert runtime_mismatch(feature_min * 60, runtime) == expected

    @pytest.mark.parametrize("feature,runtime", [(None, 130), (0, 130), (8765, None), (8765, 0)])
    def test_unknown_lengths_never_warn(self, feature, runtime):
        assert runtime_mismatch(feature, runtime) is None

    def test_warning_names_both_lengths_and_the_movie(self):
        text = runtime_warning_text(8765, 130, PART_2)
        assert text.startswith(f"Feature is 146 min; {PART_2} runs 130 min on TMDB.")
        assert "extended cut" in text

    def test_short_feature_warning_does_not_suggest_an_extended_cut(self):
        text = runtime_warning_text(100 * 60, 130, PART_2)
        assert "extended cut" not in text

    def test_no_warning_within_window(self):
        assert runtime_warning_text(131 * 60, 130, PART_2) is None


async def _set_identity(job_id, tmdb_id=12445, name=PART_2):
    async with _unit_session_factory() as session:
        job = await session.get(DiscJob, job_id)
        job.tmdb_id = tmdb_id
        job.tmdb_name = name
        job.detected_title = name
        session.add(job)
        await session.commit()


@pytest.fixture
def tmdb_runtime(monkeypatch):
    calls = []

    def _runtime(movie_id, api_key):
        calls.append(movie_id)
        return {"12445": 130, "12444": 146}.get(movie_id)

    monkeypatch.setattr(tmdb_client_module, "fetch_movie_runtime", _runtime)
    return calls


class TestFinalizeHoldsOnMismatch:
    async def test_part_1_disc_identified_as_part_2_is_held_with_the_lengths(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, ids = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_not_called()
        job = await _job(job_id)
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == MOVIE_RUNTIME_REVIEW_REASON
        assert job.runtime_warning.startswith(f"Feature is 146 min; {PART_2} runs 130 min")
        assert tmdb_runtime == ["12445"]
        (feature,) = await _titles(ids)
        assert feature.state == "matched"

    async def test_matching_runtime_files_as_usual(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(
            job_id, tmdb_id=12444, name="Harry Potter and the Deathly Hallows: Part 1"
        )

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_called_once()
        job = await _job(job_id)
        assert job.state != JobState.REVIEW_NEEDED
        assert job.runtime_warning is None

    async def test_setting_off_never_looks_up_or_holds(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.warn_movie_runtime_mismatch = False
        cfg.tmdb_api_key = "k"
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_called_once()
        assert tmdb_runtime == []
        assert (await _job(job_id)).runtime_warning is None

    async def test_with_always_review_the_warning_takes_the_reason(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = True
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"
        _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        job = await _job(job_id)
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == MOVIE_RUNTIME_REVIEW_REASON
        assert job.runtime_warning

    async def test_always_review_without_a_mismatch_keeps_its_own_reason(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = True
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"
        _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(
            job_id, tmdb_id=12444, name="Harry Potter and the Deathly Hallows: Part 1"
        )

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        job = await _job(job_id)
        assert job.review_reason == MOVIE_ALWAYS_REVIEW_REASON
        assert job.runtime_warning is None

    async def test_failed_lookup_means_no_warning(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"

        def _boom(movie_id, api_key):
            raise RuntimeError("network")

        monkeypatch.setattr(tmdb_client_module, "fetch_movie_runtime", _boom)
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_called_once()
        assert (await _job(job_id)).runtime_warning is None


class TestHoldAsksTheAi:
    async def test_runtime_hold_schedules_the_ai_identity_check(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        from app.services import ai_identity_service

        scheduled = []
        monkeypatch.setattr(
            ai_identity_service, "schedule_ai_identity", lambda j, why: scheduled.append((j, why))
        )
        cfg.always_review = False
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"
        _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        assert len(scheduled) == 1
        assert scheduled[0][0] == job_id
        assert scheduled[0][1].startswith("Feature is 146 min")

    async def test_plain_always_review_hold_does_not_ask(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        tmdb_runtime,
        job_manager_module,  # noqa: F811
    ):
        from app.services import ai_identity_service

        scheduled = []
        monkeypatch.setattr(
            ai_identity_service, "schedule_ai_identity", lambda j, why: scheduled.append((j, why))
        )
        cfg.always_review = True
        cfg.warn_movie_runtime_mismatch = True
        cfg.tmdb_api_key = "k"
        _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 146.08, False)])
        await _set_identity(
            job_id, tmdb_id=12444, name="Harry Potter and the Deathly Hallows: Part 1"
        )

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        assert scheduled == []
