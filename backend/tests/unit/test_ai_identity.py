"""AI identity suggestions (``ai_identity_suggestions``).

Job 64: the Deathly Hallows Part 1 disc (label ``Harry Potter_DeathlyHallowsP1``,
every track named "Harry Potter and the Deathly Hallows - Part 1", feature
146 min) was taken for the Harry Potter TV series, then filed as Part 2. With the
setting on, the AI picks from TMDB candidates; the pick must be a candidate, and
``ai_auto_accept`` applies it only when it is sure and fits the disc.
"""

import importlib
import json
from types import SimpleNamespace

import pytest

from app.api.websocket import manager as ws_manager
from app.core.ai_identity import (
    AUTO_ACCEPT_MIN_CONFIDENCE,
    Candidate,
    DiscEvidence,
    auto_accept_blocker,
    build_prompt,
    track_base_names,
    validate_answer,
)
from app.models import DiscJob, JobState
from app.models.disc_job import ContentType, DiscTitle, TitleState
from app.services import ai_identity_service as svc
from tests.unit.conftest import _unit_session_factory

ai_client_module = importlib.import_module("app.core.ai_client")
config_service_module = importlib.import_module("app.services.config_service")
job_manager_module = importlib.import_module("app.services.job_manager")

PART_1 = Candidate("movie", 12444, "Harry Potter and the Deathly Hallows: Part 1", "2010", 146)
PART_2 = Candidate("movie", 12445, "Harry Potter and the Deathly Hallows: Part 2", "2011", 130)
SERIES = Candidate("tv", 224377, "Harry Potter", "2027", season_count=1)
CANDIDATES = [SERIES, PART_2, PART_1]

EVIDENCE = DiscEvidence(
    volume_label="Harry Potter_DeathlyHallowsP1",
    track_names=["Harry Potter and the Deathly Hallows - Part 1"],
    tracks=[(2, 2), (6, 34), (146, 30)],
    current_guess='tv "Harry Potter" (TMDB 224377)',
    why_unsure="TMDB suggests tv but heuristics strongly suggest movie (90%).",
)


class TestPureParts:
    def test_label_queries_spell_out_the_part(self):
        assert svc.label_queries("Harry Potter_DeathlyHallowsP1") == [
            "Harry Potter Deathly Hallows Part 1"
        ]

    def test_label_queries_drop_season_disc_markers(self):
        assert svc.label_queries("THE_OFFICE_S1D2") == ["THE OFFICE"]

    def test_track_base_names(self):
        names = track_base_names(
            [
                "Harry Potter and the Deathly Hallows - Part 1_t00.mkv",
                "Harry Potter and the Deathly Hallows - Part 1_t02.mkv",
                None,
            ]
        )
        assert names == ["Harry Potter and the Deathly Hallows - Part 1"]

    def test_prompt_carries_the_evidence_and_every_candidate(self):
        prompt = build_prompt(EVIDENCE, CANDIDATES)
        assert "Harry Potter_DeathlyHallowsP1" in prompt
        assert "Harry Potter and the Deathly Hallows - Part 1" in prompt
        assert "146 min (30 ch)" in prompt
        assert (
            'id=12444 "Harry Potter and the Deathly Hallows: Part 1" (2010), runtime 146 min'
            in prompt
        )
        assert 'id=224377 "Harry Potter" (2027), 1 season(s)' in prompt

    def test_valid_pick(self):
        s = validate_answer(
            {"content_type": "movie", "tmdb_id": 12444, "confidence": 0.96, "reason": "P1"},
            CANDIDATES,
        )
        assert (s.tmdb_id, s.name, s.season, s.confidence) == (12444, PART_1.name, None, 0.96)

    @pytest.mark.parametrize(
        "raw",
        [
            {"content_type": "movie", "tmdb_id": 99999, "confidence": 0.99, "reason": "made up"},
            {"content_type": "movie", "tmdb_id": None, "confidence": 0.2, "reason": "unsure"},
            {"content_type": "movie", "tmdb_id": "abc", "confidence": 0.9, "reason": ""},
            {"content_type": "movie", "tmdb_id": True, "confidence": 0.9, "reason": ""},
            None,
            "not a dict",
        ],
    )
    def test_unusable_answers_are_ignored(self, raw):
        assert validate_answer(raw, CANDIDATES) is None

    def test_candidate_type_wins_and_season_only_for_a_show(self):
        s = validate_answer(
            {"content_type": "tv", "tmdb_id": 12444, "season": 3, "confidence": 2, "reason": "x"},
            CANDIDATES,
        )
        assert (s.content_type, s.season, s.confidence) == ("movie", None, 1.0)
        t = validate_answer(
            {"content_type": "tv", "tmdb_id": 224377, "season": 1, "confidence": 0.5, "reason": ""},
            CANDIDATES,
        )
        assert (t.content_type, t.season) == ("tv", 1)


def _pick(candidate, confidence=0.95, season=None):
    return validate_answer(
        {
            "content_type": candidate.content_type,
            "tmdb_id": candidate.tmdb_id,
            "season": season,
            "confidence": confidence,
            "reason": "r",
        },
        CANDIDATES,
    )


class TestAutoAcceptRule:
    def test_sure_pick_that_fits_the_feature_is_accepted(self):
        assert auto_accept_blocker(_pick(PART_1), CANDIDATES, EVIDENCE) is None

    def test_unsure_pick_is_not(self):
        blocker = auto_accept_blocker(
            _pick(PART_1, AUTO_ACCEPT_MIN_CONFIDENCE - 0.01), CANDIDATES, EVIDENCE
        )
        assert "confidence" in blocker

    def test_sure_pick_whose_runtime_does_not_fit_is_not(self):
        assert "130 min" in auto_accept_blocker(_pick(PART_2, 0.99), CANDIDATES, EVIDENCE)

    def test_movie_without_a_runtime_is_not(self):
        no_runtime = Candidate("movie", 1, "X", "2000", None)
        pick = validate_answer(
            {"content_type": "movie", "tmdb_id": 1, "confidence": 0.99, "reason": ""}, [no_runtime]
        )
        assert auto_accept_blocker(pick, [no_runtime], EVIDENCE) == (
            "no runtime to check the feature against"
        )

    def test_show_season_must_exist(self):
        assert "no season 3" in auto_accept_blocker(
            _pick(SERIES, 0.99, season=3), CANDIDATES, EVIDENCE
        )
        assert auto_accept_blocker(_pick(SERIES, 0.99, season=1), CANDIDATES, EVIDENCE) is None


# ---------------------------------------------------------------------------
# The background check, end to end with TMDB and the AI mocked.
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _patch(monkeypatch):
    monkeypatch.setattr(svc, "async_session", _unit_session_factory)

    async def _noop(*a, **k):
        return None

    monkeypatch.setattr(ws_manager, "broadcast_job_update", _noop)
    monkeypatch.setattr(ai_client_module, "ai_is_configured", lambda p, k: True)


@pytest.fixture
def cfg(monkeypatch):
    cfg = SimpleNamespace(
        ai_identity_suggestions=True,
        ai_auto_accept=False,
        ai_provider="anthropic",
        ai_api_key="k",
        ai_model="",
        ai_local_base_url="",
        tmdb_api_key="t",
    )

    async def _cfg():
        return cfg

    monkeypatch.setattr(config_service_module, "get_config", _cfg)
    return cfg


@pytest.fixture
def tmdb(monkeypatch):
    seen = {}

    def _gather(queries, current, api_key):
        seen["queries"] = queries
        seen["current"] = current
        return [Candidate(**vars(c)) for c in CANDIDATES]

    monkeypatch.setattr(svc, "gather_candidates", _gather)
    return seen


@pytest.fixture
def ai(monkeypatch):
    calls = []
    answer = {
        "value": {
            "content_type": "movie",
            "tmdb_id": 12444,
            "confidence": 0.96,
            "reason": "Track names say Part 1; 146 min matches.",
        }
    }

    async def _complete_json(**kwargs):
        calls.append(kwargs)
        return answer["value"]

    monkeypatch.setattr(ai_client_module, "complete_json", _complete_json)
    return SimpleNamespace(calls=calls, answer=answer)


async def _seed(state=JobState.REVIEW_NEEDED):
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id="/dev/sr0",
            volume_label="Harry Potter_DeathlyHallowsP1",
            content_type=ContentType.TV,
            state=state,
            detected_title="Harry Potter",
            tmdb_id=224377,
            review_reason="TMDB suggests tv but heuristics strongly suggest movie (90%).",
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        for idx, minutes, ch in [(0, 2.5, 2), (1, 5.7, 34), (2, 146.08, 30)]:
            session.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=idx,
                    duration_seconds=int(minutes * 60),
                    chapter_count=ch,
                    suggested_filename=f"Harry Potter and the Deathly Hallows - Part 1_t0{idx}.mkv",
                    state=TitleState.PENDING,
                )
            )
        await session.commit()
        return job.id


async def _job(job_id):
    async with _unit_session_factory() as session:
        return await session.get(DiscJob, job_id)


class TestSuggestIdentity:
    async def test_deathly_hallows_part_1_disc_gets_part_1(self, cfg, tmdb, ai):
        job_id = await _seed()

        payload = await svc.suggest_identity(job_id, "TMDB suggests tv")

        assert payload["status"] == "ready"
        assert (payload["tmdb_id"], payload["content_type"]) == (12444, "movie")
        stored = json.loads((await _job(job_id)).ai_identity_json)
        assert stored["name"] == "Harry Potter and the Deathly Hallows: Part 1"
        assert stored["status"] == "ready"
        # Searched by the track name and the spelled-out label, with the current guess.
        assert tmdb["queries"][:2] == [
            "Harry Potter and the Deathly Hallows - Part 1",
            "Harry Potter Deathly Hallows Part 1",
        ]
        assert tmdb["current"] == ("tv", 224377)
        prompt = ai.calls[0]["prompt"]
        assert "146 min (30 ch)" in prompt and "Harry Potter_DeathlyHallowsP1" in prompt
        # Hosted thinking models get room for their reasoning.
        assert ai.calls[0]["max_tokens"] >= 4096

    async def test_setting_off_never_calls_the_ai(self, cfg, tmdb, ai):
        cfg.ai_identity_suggestions = False
        job_id = await _seed()

        assert await svc.suggest_identity(job_id, "x") is None

        assert ai.calls == []
        assert (await _job(job_id)).ai_identity_json is None

    async def test_pick_outside_the_candidates_is_ignored(self, cfg, tmdb, ai):
        ai.answer["value"] = {
            "content_type": "movie",
            "tmdb_id": 55555,
            "confidence": 0.99,
            "reason": "?",
        }
        job_id = await _seed()

        assert await svc.suggest_identity(job_id, "x") is None

        assert json.loads((await _job(job_id)).ai_identity_json)["status"] == "none"

    async def test_ai_failure_means_no_suggestion(self, cfg, tmdb, monkeypatch):
        async def _boom(**kwargs):
            raise RuntimeError("provider down")

        monkeypatch.setattr(ai_client_module, "complete_json", _boom)
        job_id = await _seed()

        assert await svc.suggest_identity(job_id, "x") is None

        assert json.loads((await _job(job_id)).ai_identity_json)["status"] == "failed"

    async def test_auto_accept_applies_a_sure_fitting_pick(self, cfg, tmdb, ai, monkeypatch):
        cfg.ai_auto_accept = True
        applied = []

        async def _re_identify(job_id, title, content_type, season=None, tmdb_id=None, **kw):
            applied.append((job_id, title, content_type, season, tmdb_id))

        monkeypatch.setattr(job_manager_module.job_manager, "re_identify_job", _re_identify)
        job_id = await _seed()

        payload = await svc.suggest_identity(job_id, "x")

        assert applied == [
            (job_id, "Harry Potter and the Deathly Hallows: Part 1", "movie", None, 12444)
        ]
        assert payload["status"] == "applied"

    async def test_auto_accept_leaves_a_misfit_pick_as_a_suggestion(
        self, cfg, tmdb, ai, monkeypatch
    ):
        cfg.ai_auto_accept = True
        ai.answer["value"] = {
            "content_type": "movie",
            "tmdb_id": 12445,
            "confidence": 0.99,
            "reason": "?",
        }
        applied = []

        async def _re_identify(*a, **k):
            applied.append(a)

        monkeypatch.setattr(job_manager_module.job_manager, "re_identify_job", _re_identify)
        job_id = await _seed()

        payload = await svc.suggest_identity(job_id, "x")

        assert applied == []
        assert payload["status"] == "ready"
        assert "130 min" in payload["auto_accept_blocked"]

    async def test_auto_accept_off_never_applies(self, cfg, tmdb, ai, monkeypatch):
        applied = []

        async def _re_identify(*a, **k):
            applied.append(a)

        monkeypatch.setattr(job_manager_module.job_manager, "re_identify_job", _re_identify)
        job_id = await _seed()

        payload = await svc.suggest_identity(job_id, "x")

        assert applied == []
        assert payload["status"] == "ready"
        assert "auto_accept_blocked" not in payload

    async def test_a_persons_answer_during_the_check_wins(self, cfg, tmdb, monkeypatch):
        job_id = await _seed()

        async def _complete_json(**kwargs):
            # The person re-identifies while the AI is thinking.
            async with _unit_session_factory() as session:
                job = await session.get(DiscJob, job_id)
                job.tmdb_id = 12445
                job.content_type = ContentType.MOVIE
                session.add(job)
                await session.commit()
            return {"content_type": "movie", "tmdb_id": 12444, "confidence": 0.99, "reason": "x"}

        monkeypatch.setattr(ai_client_module, "complete_json", _complete_json)

        assert await svc.suggest_identity(job_id, "x") is None

        assert (await _job(job_id)).ai_identity_json is None


class TestSchedule:
    async def test_one_check_at_a_time_per_job(self, monkeypatch):
        import asyncio

        started = []
        gate = asyncio.Event()

        async def _slow(job_id, why):
            started.append(job_id)
            await gate.wait()

        monkeypatch.setattr(svc, "suggest_identity", _slow)
        svc.schedule_ai_identity(7, "a")
        svc.schedule_ai_identity(7, "b")
        await asyncio.sleep(0)
        assert started == [7]
        gate.set()
        await asyncio.sleep(0.01)
        assert 7 not in svc._tasks
